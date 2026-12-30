import { Injectable, Logger } from '@nestjs/common';
import * as QRCode from 'qrcode';
import { PrismaService } from '../../prisma/prisma.service';
import { StorageService } from '../../common/storage/storage.service';
import { escapeHtml, renderHtmlToPdf, renderHtmlsToPdfs } from './pdf-render.util';
import { MEETDAY_FULL_LOGO_DATA_URI } from '../../common/assets/meetday-full-logo.base64';

const TICKET_SIZE = { width: '430px', height: '800px' };

interface RenderAttendee {
  fullName: string;
  ticketName: string;
  ticketCode: string;
  qrDataUrl: string;
  email: string | null;
  isLead: boolean;
}

interface TicketDateStamp {
  monthLabel: string;
  dayLabel: string;
  weekdayLabel: string;
  yearLabel: string;
}

interface TicketRenderData {
  bookingId: string;
  eventTitle: string;
  eventDate: string;
  startTime: string;
  endTime: string;
  venue: string;
  categoryTag: string;
  communityName: string | null;
  isPartner?: boolean;
  coverBase64: string;
  dateStamp: TicketDateStamp;
  bookerEmail: string | null;
  attendees: RenderAttendee[];
}

export interface TicketedEmailAttendee {
  id: string;
  fullName: string;
  ticketName: string;
  ticketCode: string;
  cid: string;
  qrPngBuffer: Buffer;
}

export interface TicketedEmailData {
  orderId: string;
  bookingId: string;
  buyerEmail: string | null;
  buyerName: string;
  communityName: string | null;
  isPartner?: boolean;
  eventTitle: string;
  eventDate: string;
  startTime: string;
  endTime: string;
  venueName: string;
  city: string;
  subtotal: number;
  discountAmount: number;
  couponCode: string | null;
  platformFee: number;
  taxAmount: number;
  totalAmount: number;
  razorpayPaymentId: string | null;
  confirmedAt: string;
  tierSummary: Array<{ name: string; quantity: number; unitPrice: number }>;
  attendees: TicketedEmailAttendee[];
}

export interface CommunitySaleEmailData {
  orderId: string;
  bookingId: string;
  organizerEmail: string;
  organizerFirstName?: string;
  communityName: string;
  eventTitle: string;
  eventDate: string;
  startTime: string;
  endTime: string;
  venueName: string;
  city: string;
  buyerName: string;
  totalTicketsOrdered: number;
  tierBreakdown: Array<{ name: string; quantity: number }>;
  couponCode: string | null;
  communityAllocation: {
    maxTickets: number | null;
    soldCount: number;
    remaining: number | null;
    tierCaps?: Array<{
      ticketName: string;
      maxTickets: number | null;
      soldCount: number;
      remaining: number | null;
    }>;
  };
}

export async function generateTicketQrDataUrl(ticketCode: string): Promise<string> {
  return QRCode.toDataURL(ticketCode, {
    width: 240,
    margin: 2,
    color: { dark: '#111111', light: '#ffffff' },
  });
}

export async function generateTicketQrPngBuffer(ticketCode: string): Promise<Buffer> {
  return QRCode.toBuffer(ticketCode, {
    type: 'png',
    width: 240,
    margin: 2,
    color: { dark: '#111111', light: '#ffffff' },
  });
}

function isEmail(value: string | null | undefined): value is string {
  return !!value && value.includes('@');
}

@Injectable()
export class TicketPdfService {
  private readonly logger = new Logger(TicketPdfService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storageService: StorageService,
  ) {}

  async getOrderSummary(orderId: string): Promise<{ email: string | null; eventTitle: string }> {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: {
        user: { select: { email: true } },
        event: { select: { title: true } },
      },
    });
    if (!order) throw new Error(`Order ${orderId} not found`);
    return {
      email: order.user.email ?? null,
      eventTitle: order.event.title,
    };
  }

  // Generates the ticket PDF and persists it to GCS, recording the object key on
  // the order. Returns the buffer too so callers (e.g. the confirmation email)
  // reuse the same render instead of generating it twice.
  async persistForOrder(orderId: string): Promise<{ key: string; buffer: Buffer }> {
    const buffer = await this.generateForOrder(orderId);
    const key = `orders/${orderId}/ticket.pdf`;
    await this.storageService.uploadBuffer(key, buffer, 'application/pdf');
    await this.prisma.order.update({
      where: { id: orderId },
      data: { ticketPdfKey: key },
    });
    return { key, buffer };
  }

  // Returns a short-lived presigned URL for the order's ticket PDF. If the PDF
  // has not been persisted yet (orders confirmed before this feature, or whose
  // email job hasn't run), it is generated and persisted on first access.
  async getDownloadUrl(orderId: string): Promise<string> {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { ticketPdfKey: true },
    });
    if (!order) throw new Error(`Order ${orderId} not found`);

    const key = order.ticketPdfKey ?? (await this.persistForOrder(orderId)).key;
    return this.storageService.getPresignedDownloadUrl(key);
  }

  // Full ticket PDF — one page per attendee. This is what gets persisted for the
  // in-app download endpoint (the booker sees every ticket in the order).
  async generateForOrder(orderId: string): Promise<Buffer> {
    const data = await this.loadTicketRenderData(orderId);
    const html = this.buildTicketHtmlFor(data, data.attendees);
    return renderHtmlToPdf(html, TICKET_SIZE);
  }

  // Splits an order's tickets into one PDF per recipient for emailing:
  //  - the booker (lead attendee) gets their own ticket(s), plus any attendee
  //    with no/invalid email folded in so nothing is lost;
  //  - every other attendee with a valid email gets only their own ticket.
  // The booker bucket is `isBooker: true` so the caller can attach the invoice.
  async generateRecipientTickets(
    orderId: string,
  ): Promise<{ eventTitle: string; recipients: Array<{ email: string; isBooker: boolean; buffer: Buffer }> }> {
    const data = await this.loadTicketRenderData(orderId);
    const bookerKey = isEmail(data.bookerEmail) ? data.bookerEmail.toLowerCase() : null;

    const buckets = new Map<string, { email: string; isBooker: boolean; attendees: RenderAttendee[] }>();
    for (const attendee of data.attendees) {
      const own = attendee.isLead ? data.bookerEmail : attendee.email;
      const foldToBooker = attendee.isLead || !isEmail(own) || (bookerKey !== null && own.toLowerCase() === bookerKey);

      let key: string;
      let email: string;
      let isBooker: boolean;
      if (foldToBooker) {
        // No booker email → can't email this bucket; the ticket stays in the download.
        if (bookerKey === null) continue;
        key = bookerKey;
        email = data.bookerEmail as string;
        isBooker = true;
      } else {
        key = (own as string).toLowerCase();
        email = own as string;
        isBooker = false;
      }

      const bucket = buckets.get(key) ?? { email, isBooker, attendees: [] };
      bucket.attendees.push(attendee);
      buckets.set(key, bucket);
    }

    const list = [...buckets.values()];
    const htmls = list.map((b) => this.buildTicketHtmlFor(data, b.attendees));
    const pdfs = await renderHtmlsToPdfs(htmls, TICKET_SIZE);

    return {
      eventTitle: data.eventTitle,
      recipients: list.map((b, i) => ({ email: b.email, isBooker: b.isBooker, buffer: pdfs[i] })),
    };
  }

  private buildTicketHtmlFor(data: TicketRenderData, attendees: RenderAttendee[]): string {
    return buildTicketHtml({
      bookingId: data.bookingId,
      eventTitle: data.eventTitle,
      eventDate: data.eventDate,
      startTime: data.startTime,
      endTime: data.endTime,
      venue: data.venue,
      categoryTag: data.categoryTag,
      communityName: data.communityName,
      isPartner: data.isPartner,
      coverBase64: data.coverBase64,
      dateStamp: data.dateStamp,
      attendees,
    });
  }

  private async loadTicketRenderData(orderId: string): Promise<TicketRenderData> {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: {
        user: { select: { email: true } },
        communityEligibility: {
          select: {
            partnerName: true,
            isPartner: true,
            hostProfile: {
              select: { communityName: true, displayName: true },
            },
          },
        },
        event: {
          select: {
            title: true,
            eventDate: true,
            startTime: true,
            endTime: true,
            venueName: true,
            city: true,
            category: { select: { name: true } },
            media: {
              where: { type: { in: ['COVER', 'GALLERY'] } },
              orderBy: { order: 'asc' },
              select: { url: true, type: true },
            },
          },
        },
        items: {
          include: {
            ticket: { select: { name: true } },
            attendees: {
              where: { cancelledAt: null },
              orderBy: { isLead: 'desc' },
            },
          },
        },
      },
    });

    if (!order) throw new Error(`Order ${orderId} not found`);

    let coverBase64 = '';
    const pdfBannerMedia = order.event.media.find((m) => m.type === 'GALLERY');
    const posterMedia = order.event.media.find((m) => m.type === 'COVER');
    const coverKey = posterMedia?.url ?? pdfBannerMedia?.url ?? order.event.media[0]?.url;
    if (coverKey) {
      try {
        const signedUrl = await this.storageService.getPresignedDownloadUrl(coverKey);
        const res = await fetch(signedUrl);
        if (res.ok) {
          const buf = Buffer.from(await res.arrayBuffer());
          const mime = res.headers.get('content-type') ?? 'image/jpeg';
          coverBase64 = `data:${mime};base64,${buf.toString('base64')}`;
        }
      } catch (err) {
        this.logger.warn(`Could not fetch cover image for order ${orderId}: ${(err as Error).message}`);
      }
    }

    const attendees: RenderAttendee[] = await Promise.all(
      order.items.flatMap((item) =>
        item.attendees.map(async (attendee) => ({
          fullName: attendee.fullName,
          ticketName: item.ticket.name,
          ticketCode: attendee.ticketCode,
          email: attendee.email,
          isLead: attendee.isLead,
          qrDataUrl: await generateTicketQrDataUrl(attendee.ticketCode),
        })),
      ),
    );

    const parsedDate = order.event.eventDate ? new Date(order.event.eventDate) : null;
    const eventDate =
      parsedDate && !Number.isNaN(parsedDate.getTime())
        ? parsedDate.toLocaleDateString('en-IN', {
            weekday: 'short',
            day: 'numeric',
            month: 'short',
            year: 'numeric',
          })
        : '';
    const dateStamp: TicketDateStamp =
      parsedDate && !Number.isNaN(parsedDate.getTime())
        ? {
            monthLabel: parsedDate.toLocaleDateString('en-IN', { month: 'short' }).toUpperCase(),
            dayLabel: String(parsedDate.getDate()).padStart(2, '0'),
            weekdayLabel: parsedDate.toLocaleDateString('en-IN', { weekday: 'long' }).toUpperCase(),
            yearLabel: String(parsedDate.getFullYear()),
          }
        : { monthLabel: 'EVENT', dayLabel: '--', weekdayLabel: '', yearLabel: '' };

    const communityName = order.communityEligibility
      ? order.communityEligibility.isPartner || !order.communityEligibility.hostProfile
        ? order.communityEligibility.partnerName?.trim() || 'Partner'
        : order.communityEligibility.hostProfile.communityName?.trim() ||
          order.communityEligibility.hostProfile.displayName?.trim() ||
          null
      : null;

    return {
      bookingId: order.bookingId,
      eventTitle: order.event.title,
      eventDate,
      startTime: order.event.startTime ?? '',
      endTime: order.event.endTime ?? '',
      venue: [order.event.venueName, order.event.city].filter(Boolean).join(', '),
      categoryTag: order.event.category?.name?.toUpperCase() ?? '',
      communityName,
      isPartner: Boolean(
        order.communityEligibility &&
          (order.communityEligibility.isPartner || !order.communityEligibility.hostProfile),
      ),
      coverBase64,
      dateStamp,
      bookerEmail:
        attendees.find((a) => a.email)?.email ??
        order.user.email ??
        null,
      attendees,
    };
  }

  async loadTicketedEmailData(orderId: string): Promise<TicketedEmailData> {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        bookingId: true,
        subtotal: true,
        discountAmount: true,
        platformFee: true,
        taxAmount: true,
        totalAmount: true,
        razorpayPaymentId: true,
        confirmedAt: true,
        user: { select: { email: true, firstName: true, lastName: true } },
        coupon: { select: { code: true } },
        communityEligibility: {
          select: {
            partnerName: true,
            isPartner: true,
            hostProfile: { select: { communityName: true, displayName: true } },
          },
        },
        event: {
          select: {
            title: true,
            eventDate: true,
            startTime: true,
            endTime: true,
            venueName: true,
            city: true,
          },
        },
        items: {
          include: {
            ticket: { select: { name: true } },
            attendees: {
              where: { cancelledAt: null },
              orderBy: { isLead: 'desc' },
            },
          },
        },
      },
    });
    if (!order) throw new Error(`Order ${orderId} not found`);

    const attendees: TicketedEmailAttendee[] = await Promise.all(
      order.items.flatMap((item) =>
        item.attendees.map(async (attendee, idx) => ({
          id: attendee.id,
          fullName: attendee.fullName,
          ticketName: item.ticket.name,
          ticketCode: attendee.ticketCode,
          cid: `ticket-qr-${attendee.id || idx}`,
          qrPngBuffer: await generateTicketQrPngBuffer(attendee.ticketCode),
        })),
      ),
    );

    const eventDate = order.event.eventDate
      ? new Date(order.event.eventDate).toLocaleDateString('en-IN', {
          weekday: 'short',
          day: 'numeric',
          month: 'long',
          year: 'numeric',
        })
      : '';
    const confirmedAt = order.confirmedAt
      ? new Date(order.confirmedAt).toLocaleString('en-IN', {
          day: 'numeric',
          month: 'short',
          year: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
          timeZone: 'Asia/Kolkata',
        })
      : '';
    const buyerName =
      attendees[0]?.fullName ||
      [order.user.firstName, order.user.lastName].filter(Boolean).join(' ').trim() ||
      'Meetday Guest';
    const communityName = order.communityEligibility
      ? order.communityEligibility.isPartner || !order.communityEligibility.hostProfile
        ? order.communityEligibility.partnerName?.trim() || 'Partner'
        : order.communityEligibility.hostProfile.communityName ??
          order.communityEligibility.hostProfile.displayName ??
          null
      : null;

    return {
      orderId: order.id,
      bookingId: order.bookingId,
      buyerEmail:
        order.items.flatMap((i) => i.attendees).find((a) => a.email)?.email ??
        order.user.email ??
        null,
      buyerName,
      communityName,
      isPartner: Boolean(
        order.communityEligibility &&
          (order.communityEligibility.isPartner || !order.communityEligibility.hostProfile),
      ),
      eventTitle: order.event.title,
      eventDate,
      startTime: order.event.startTime ?? '',
      endTime: order.event.endTime ?? '',
      venueName: order.event.venueName ?? '',
      city: order.event.city ?? '',
      subtotal: Number(order.subtotal ?? order.totalAmount),
      discountAmount: Number(order.discountAmount ?? 0),
      couponCode: order.coupon?.code ?? null,
      platformFee: Number(order.platformFee ?? 0),
      taxAmount: Number(order.taxAmount ?? 0),
      totalAmount: Number(order.totalAmount),
      razorpayPaymentId: order.razorpayPaymentId ?? null,
      confirmedAt,
      tierSummary: order.items.map((item) => ({
        name: item.ticket.name,
        quantity: item.quantity,
        unitPrice: Number(item.unitPrice),
      })),
      attendees,
    };
  }

  async loadCommunitySaleEmailData(orderId: string): Promise<CommunitySaleEmailData | null> {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        bookingId: true,
        coupon: { select: { code: true } },
        user: { select: { firstName: true, lastName: true } },
        communityEligibility: {
          select: {
            maxTickets: true,
            soldCount: true,
            ticketCaps: {
              select: {
                ticketId: true,
                maxTickets: true,
                soldCount: true,
              },
            },
            hostProfile: {
              select: {
                communityName: true,
                displayName: true,
                user: { select: { email: true, firstName: true } },
              },
            },
          },
        },
        event: {
          select: {
            title: true,
            eventDate: true,
            startTime: true,
            endTime: true,
            venueName: true,
            city: true,
            tickets: {
              select: { id: true, name: true },
              orderBy: { createdAt: 'asc' },
            },
          },
        },
        items: {
          select: {
            quantity: true,
            ticket: { select: { name: true } },
            attendees: {
              where: { cancelledAt: null },
              take: 1,
              orderBy: { isLead: 'desc' },
              select: { fullName: true },
            },
          },
        },
      },
    });

    const organizerEmail = order?.communityEligibility?.hostProfile?.user?.email?.trim();
    if (!order || !order.communityEligibility || !order.communityEligibility.hostProfile || !organizerEmail) {
      return null;
    }

    const hp = order.communityEligibility.hostProfile;
    const communityName = hp.communityName ?? hp.displayName ?? 'Community';
    const buyerName =
      order.items.find((i) => i.attendees[0]?.fullName)?.attendees[0]?.fullName?.trim() ||
      [order.user.firstName, order.user.lastName].filter(Boolean).join(' ').trim() ||
      'Ticket Buyer';
    const totalTicketsOrdered = order.items.reduce((sum, item) => sum + item.quantity, 0);
    const tierBreakdown = order.items.map((item) => ({
      name: item.ticket.name,
      quantity: item.quantity,
    }));

    const maxTickets = order.communityEligibility.maxTickets;
    const soldCount = order.communityEligibility.soldCount;
    const remaining =
      maxTickets !== null ? Math.max(0, maxTickets - soldCount) : null;

    const eventDate = order.event.eventDate
      ? new Date(order.event.eventDate).toLocaleDateString('en-IN', {
          weekday: 'short',
          day: 'numeric',
          month: 'long',
          year: 'numeric',
        })
      : '';

    const capByTicketId = new Map(
      (order.communityEligibility.ticketCaps ?? []).map((cap) => [cap.ticketId, cap]),
    );
    const tierCaps = order.event.tickets
      .map((t) => {
        const cap = capByTicketId.get(t.id);
        const capMax = cap?.maxTickets ?? null;
        const capSold = cap?.soldCount ?? 0;
        if (capMax === 0 && capSold === 0) return null;
        return {
          ticketName: t.name,
          maxTickets: capMax,
          soldCount: capSold,
          remaining: capMax !== null ? Math.max(0, capMax - capSold) : null,
        };
      })
      .filter((row): row is NonNullable<typeof row> => row !== null);

    return {
      orderId: order.id,
      bookingId: order.bookingId,
      organizerEmail,
      organizerFirstName: hp.user.firstName ?? undefined,
      communityName,
      eventTitle: order.event.title,
      eventDate,
      startTime: order.event.startTime ?? '',
      endTime: order.event.endTime ?? '',
      venueName: order.event.venueName ?? '',
      city: order.event.city ?? '',
      buyerName,
      totalTicketsOrdered,
      tierBreakdown,
      couponCode: order.coupon?.code ?? null,
      communityAllocation: {
        maxTickets,
        soldCount,
        remaining,
        tierCaps,
      },
    };
  }
}

function buildTicketHtml(opts: {
  bookingId: string;
  eventTitle: string;
  eventDate: string;
  startTime: string;
  endTime: string;
  venue: string;
  categoryTag: string;
  communityName: string | null;
  isPartner?: boolean;
  coverBase64: string;
  dateStamp: TicketDateStamp;
  attendees: Array<{ fullName: string; ticketName: string; ticketCode: string; qrDataUrl: string }>;
}): string {
  const {
    bookingId,
    eventTitle,
    eventDate,
    startTime,
    endTime,
    venue,
    categoryTag,
    communityName,
    isPartner,
    coverBase64,
    dateStamp,
    attendees,
  } = opts;

  const timeRange = [startTime, endTime].filter(Boolean).join(' – ');
  const dateAndTime = [eventDate, timeRange].filter(Boolean).join('  •  ');
  const badgeText = communityName
    ? `${isPartner ? 'PARTNER' : 'COMMUNITY'} · ${communityName}`
    : categoryTag || 'OFFICIAL ENTRY PASS';

  const calendarSvg = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="#111111" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="3"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>`;
  const pinSvg = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="#111111" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M21 10c0 7-9 13-9 13S3 17 3 10a9 9 0 1 1 18 0z"/><circle cx="12" cy="10" r="3"/></svg>`;

  const pages = attendees
    .map(
      (a, idx) => `
    <div class="page">
      <article class="pass-card">
        <!-- Top Meetday Wordmark & Status -->
        <header class="pass-header">
          <img class="brand-logo" src="${MEETDAY_FULL_LOGO_DATA_URI}" alt="Meetday" />
          <span class="status-pill">&#10003;&nbsp;CONFIRMED</span>
        </header>

        <!-- Event Poster Artwork or Graphic Date Banner -->
        ${
          coverBase64
            ? `<div class="poster-wrap">
                <img class="poster-img" src="${coverBase64}" alt="${escapeHtml(eventTitle)}" />
                <div class="poster-scrim"></div>
                <span class="poster-badge">${escapeHtml(badgeText)}</span>
                ${
                  attendees.length > 1
                    ? `<span class="poster-count">PASS ${idx + 1} OF ${attendees.length}</span>`
                    : ''
                }
              </div>`
            : `<div class="poster-fallback">
                <div class="poster-fallback-date">
                  ${dateStamp.weekdayLabel ? `<span class="pf-week">${escapeHtml(dateStamp.weekdayLabel)}</span>` : ''}
                  <div class="pf-main">
                    <span class="pf-month">${escapeHtml(dateStamp.monthLabel)}</span>
                    <span class="pf-day">${escapeHtml(dateStamp.dayLabel)}</span>
                  </div>
                  ${dateStamp.yearLabel ? `<span class="pf-year">${escapeHtml(dateStamp.yearLabel)}</span>` : ''}
                </div>
                <div class="poster-fallback-right">
                  ${
                    attendees.length > 1
                      ? `<span class="poster-count-dark">PASS ${idx + 1} OF ${attendees.length}</span>`
                      : ''
                  }
                  <span class="poster-badge">${escapeHtml(badgeText)}</span>
                </div>
              </div>`
        }

        <!-- Event Title & Venue/Time Metadata -->
        <section class="event-section">
          <h1 class="event-title">${escapeHtml(eventTitle)}</h1>
          <div class="meta-card">
            ${
              dateAndTime
                ? `<div class="meta-row">
                    <span class="meta-ico yellow">${calendarSvg}</span>
                    <span class="meta-txt">${escapeHtml(dateAndTime)}</span>
                  </div>`
                : ''
            }
            ${
              venue
                ? `<div class="meta-row">
                    <span class="meta-ico purple">${pinSvg}</span>
                    <span class="meta-txt">${escapeHtml(venue)}</span>
                  </div>`
                : ''
            }
          </div>
        </section>

        <!-- Signature Perforated Tear Seam -->
        <div class="seam">
          <span class="notch left"></span>
          <div class="seam-line"></div>
          <span class="notch right"></span>
        </div>

        <!-- Holder + Ticket Type + High-Contrast Scannable QR -->
        <section class="qr-section">
          <div class="holder-strip">
            <div class="holder-col">
              <span class="field-lbl">PASS HOLDER</span>
              <span class="holder-name">${escapeHtml(a.fullName)}</span>
            </div>
            <div class="tier-col">
              <span class="field-lbl">TICKET TYPE</span>
              <span class="tier-pill">${escapeHtml(a.ticketName)}</span>
            </div>
          </div>

          <div class="qr-card">
            <img src="${a.qrDataUrl}" alt="Ticket QR Code" />
          </div>

          <p class="scan-hint">Turn screen brightness to maximum at entry &middot; Admits 1 once</p>
        </section>

        <!-- Booking ID Footer -->
        <footer class="pass-footer">
          <div class="bk-block">
            <span class="bk-lbl">BOOKING REFERENCE</span>
            <span class="bk-id">${escapeHtml(bookingId)}</span>
          </div>
          <span class="admit-chip">ADMIT 1 &bull; ${idx + 1}/${attendees.length}</span>
        </footer>
      </article>
    </div>`,
    )
    .join('');

  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<style>
  @page { size: 430px 800px; margin: 0; }
  * { margin: 0; padding: 0; box-sizing: border-box; }
  html, body {
    width: 430px;
    background: #EE2C2C;
    font-family: 'Helvetica Neue', 'Segoe UI', Arial, sans-serif;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }
  .page {
    width: 430px;
    height: 800px;
    padding: 14px;
    background: #EE2C2C;
    page-break-after: always;
    break-after: page;
    overflow: hidden;
  }
  .page:last-child {
    page-break-after: auto;
    break-after: auto;
  }
  .pass-card {
    width: 100%;
    height: 100%;
    background: #FFFFFF;
    border: 3px solid #111111;
    border-radius: 26px;
    overflow: hidden;
    display: flex;
    flex-direction: column;
    position: relative;
  }
  .pass-header {
    height: 52px;
    padding: 0 18px;
    background: #FFFFFF;
    border-bottom: 2.5px solid #111111;
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-shrink: 0;
  }
  .brand-logo {
    height: 24px;
    width: auto;
    display: block;
    object-fit: contain;
  }
  .status-pill {
    display: inline-flex;
    align-items: center;
    background: #16A34A;
    color: #FFFFFF;
    border: 1.5px solid #111111;
    border-radius: 999px;
    font-size: 9px;
    font-weight: 900;
    letter-spacing: 0.08em;
    padding: 4px 10px;
    box-shadow: 1.5px 1.5px 0 #111111;
  }
  .poster-wrap {
    width: 100%;
    aspect-ratio: 2 / 1;
    height: 198px;
    position: relative;
    overflow: hidden;
    background: #1E1B4B;
    border-bottom: 2.5px solid #111111;
    flex-shrink: 0;
  }
  .poster-img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }
  .poster-scrim {
    position: absolute;
    inset: 0;
    background: linear-gradient(to bottom, rgba(0,0,0,0.08) 0%, rgba(0,0,0,0.12) 50%, rgba(0,0,0,0.68) 100%);
  }
  .poster-badge {
    position: absolute;
    left: 14px;
    bottom: 12px;
    max-width: 260px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    background: #6C32D1;
    color: #FFFFFF;
    border: 1.5px solid #111111;
    border-radius: 999px;
    padding: 4px 11px;
    font-size: 9.5px;
    font-weight: 800;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    box-shadow: 2px 2px 0 #111111;
  }
  .poster-count {
    position: absolute;
    right: 14px;
    top: 12px;
    background: #FFC940;
    color: #111111;
    border: 1.5px solid #111111;
    border-radius: 999px;
    padding: 3px 9px;
    font-size: 9px;
    font-weight: 900;
    letter-spacing: 0.08em;
    box-shadow: 2px 2px 0 #111111;
  }
  .poster-fallback {
    height: 148px;
    background: #FFC940;
    border-bottom: 2.5px solid #111111;
    padding: 16px 18px;
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 10px;
    position: relative;
    flex-shrink: 0;
  }
  .poster-fallback-date {
    display: flex;
    flex-direction: column;
    line-height: 1;
  }
  .pf-week {
    font-size: 9px;
    font-weight: 900;
    letter-spacing: 0.16em;
    color: rgba(17,17,17,0.65);
    margin-bottom: 4px;
  }
  .pf-main {
    display: flex;
    align-items: baseline;
    gap: 6px;
  }
  .pf-month {
    font-size: 15px;
    font-weight: 900;
    letter-spacing: 0.14em;
    color: #EE2C2C;
  }
  .pf-day {
    font-size: 46px;
    font-weight: 900;
    color: #111111;
    letter-spacing: -0.02em;
  }
  .pf-year {
    font-size: 10px;
    font-weight: 900;
    letter-spacing: 0.14em;
    color: rgba(17,17,17,0.58);
    margin-top: 3px;
  }
  .poster-fallback-right {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    justify-content: flex-start;
    gap: 8px;
  }
  .poster-fallback .poster-badge {
    position: absolute;
    left: 18px;
    bottom: 12px;
    max-width: 356px;
  }
  .poster-count-dark {
    background: #1E1B4B;
    color: #FFFFFF;
    border: 1.5px solid #111111;
    border-radius: 999px;
    padding: 3px 9px;
    font-size: 9px;
    font-weight: 900;
    letter-spacing: 0.08em;
  }
  .event-section {
    padding: 11px 18px 9px;
    display: flex;
    flex-direction: column;
    gap: 8px;
    flex-shrink: 0;
  }
  .event-title {
    font-size: 18.5px;
    font-weight: 900;
    line-height: 1.16;
    color: #111111;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .meta-card {
    background: #F8FAFC;
    border: 1.5px solid rgba(17,17,17,0.18);
    border-radius: 14px;
    padding: 9px 12px;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .meta-row {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .meta-ico {
    width: 22px;
    height: 22px;
    border-radius: 6px;
    border: 1px solid #111111;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 11px;
    flex-shrink: 0;
  }
  .meta-ico.yellow { background: #FFC940; }
  .meta-ico.purple { background: #EDE9FE; }
  .meta-txt {
    font-size: 11.5px;
    font-weight: 700;
    color: #1F2937;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .seam {
    height: 22px;
    display: flex;
    align-items: center;
    position: relative;
    flex-shrink: 0;
  }
  .seam-line {
    width: 100%;
    border-top: 2px dashed rgba(17,17,17,0.28);
    margin: 0 12px;
  }
  .notch {
    width: 22px;
    height: 22px;
    border-radius: 999px;
    background: #EE2C2C;
    border: 2.5px solid #111111;
    position: absolute;
    top: 0;
  }
  .notch.left { left: -13px; }
  .notch.right { right: -13px; }
  .qr-section {
    flex: 1;
    padding: 8px 18px 10px;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: space-between;
    min-height: 0;
  }
  .holder-strip {
    width: 100%;
    background: #FFFBEB;
    border: 2px solid #111111;
    border-radius: 14px;
    padding: 8px 12px;
    box-shadow: 3px 3px 0 #111111;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }
  .holder-col {
    display: flex;
    flex-direction: column;
    min-width: 0;
    flex: 1;
  }
  .tier-col {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    flex-shrink: 0;
    max-width: 48%;
  }
  .field-lbl {
    font-size: 8.5px;
    font-weight: 900;
    letter-spacing: 0.1em;
    color: rgba(17,17,17,0.52);
    text-transform: uppercase;
    margin-bottom: 2px;
  }
  .holder-name {
    font-size: 13.5px;
    font-weight: 900;
    color: #111111;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .tier-pill {
    display: inline-block;
    background: #EE2C2C;
    color: #FFFFFF;
    border: 1.5px solid #111111;
    border-radius: 999px;
    padding: 3px 10px;
    font-size: 10.5px;
    font-weight: 900;
    letter-spacing: 0.04em;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 100%;
  }
  .qr-card {
    background: #FFFFFF;
    border: 2.5px solid #111111;
    border-radius: 18px;
    padding: 8px;
    box-shadow: 4px 4px 0 #111111;
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }
  .qr-card img {
    width: 150px;
    height: 150px;
    display: block;
  }
  .scan-hint {
    font-size: 9.5px;
    font-weight: 700;
    color: rgba(17,17,17,0.52);
    text-align: center;
  }
  .pass-footer {
    height: 48px;
    background: #1E1B4B;
    border-top: 2.5px solid #111111;
    padding: 0 18px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-shrink: 0;
  }
  .bk-block {
    display: flex;
    flex-direction: column;
    gap: 1px;
  }
  .bk-lbl {
    font-size: 8px;
    font-weight: 800;
    letter-spacing: 0.12em;
    color: rgba(255,255,255,0.65);
  }
  .bk-id {
    font-family: 'Courier New', monospace;
    font-size: 14px;
    font-weight: 900;
    color: #FFC940;
    letter-spacing: 0.08em;
  }
  .admit-chip {
    background: rgba(255,255,255,0.14);
    border: 1px solid rgba(255,255,255,0.35);
    border-radius: 999px;
    color: #FFFFFF;
    font-size: 9.5px;
    font-weight: 800;
    letter-spacing: 0.08em;
    padding: 4px 10px;
  }
</style>
</head>
<body>${pages}</body>
</html>`;
}
