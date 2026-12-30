import {
  BadRequestException,
  ForbiddenException,
  GoneException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomBytes } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { CreateScannerSessionDto } from './dto/create-scanner-session.dto';
import { ScanTicketDto } from './dto/scan-ticket.dto';
import { AuditLogService } from '../audit-log/audit-log.service';
import { MailService } from '../../common/mail/mail.service';
import { getEventEndAt, parseTimeOfDay } from '../events/event-time.util';

const SCANNER_ADMIN_ROLES = new Set(['SUPER_ADMIN', 'CITY_ADMIN', 'MODERATOR']);

export interface ScannerCaller {
  uid: string;
  email?: string;
  emailVerified?: boolean;
}

@Injectable()
export class CheckInService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    private readonly auditLogService: AuditLogService,
    private readonly mailService: MailService,
  ) {}

  private async assertScannerCallerAuthorized(
    session: { staffEmail: string },
    caller?: ScannerCaller,
  ): Promise<void> {
    if (!caller?.uid) {
      throw new UnauthorizedException('Please sign in with your approved email account to use this scanner');
    }

    const callerEmail = caller.email?.trim().toLowerCase();
    const allowedEmail = session.staffEmail?.trim().toLowerCase();
    if (callerEmail && caller.emailVerified && callerEmail === allowedEmail) {
      return;
    }

    const dbUser = await this.prisma.user.findUnique({
      where: { firebaseUid: caller.uid },
      select: {
        isActive: true,
        deletedAt: true,
        role: { select: { name: true } },
        adminRole: { select: { name: true } },
      },
    });

    const isAdmin =
      !!dbUser &&
      dbUser.isActive &&
      !dbUser.deletedAt &&
      (SCANNER_ADMIN_ROLES.has(dbUser.role?.name) ||
        (!!dbUser.adminRole && SCANNER_ADMIN_ROLES.has(dbUser.adminRole.name)));

    if (!isAdmin) {
      throw new ForbiddenException(
        'This scanner link is assigned to a different email account. Sign in with the approved email or an admin account.',
      );
    }
  }

  private buildCommunityScannerUrl(token: string): string {
    const appUrl = (this.configService.get<string>('frontendUrl') ?? '').replace(/\/+$/, '');
    return `${appUrl}/community/scan?token=${token}`;
  }

  private isPartnerOrder(order: {
    communityEligibility?: {
      isPartner?: boolean;
      hostProfile?: { communityName: string | null; displayName: string | null } | null;
    } | null;
  }): boolean {
    const el = order.communityEligibility;
    return Boolean(el && (el.isPartner || !el.hostProfile));
  }

  private extractCommunityName(order: {
    communityEligibility?: {
      partnerName?: string | null;
      isPartner?: boolean;
      hostProfile?: { communityName: string | null; displayName: string | null } | null;
    } | null;
  }): string | null {
    const el = order.communityEligibility;
    if (!el) return null;
    if (el.isPartner || !el.hostProfile) {
      return el.partnerName || null;
    }
    return el.hostProfile.communityName || el.hostProfile.displayName || null;
  }

  async getOrCreateAdminScannerSession(adminUserId: string, eventId: string) {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: {
        id: true,
        kind: true,
        title: true,
        eventDate: true,
        endDate: true,
        startTime: true,
        endTime: true,
      },
    });
    if (!event) throw new NotFoundException('Event not found');
    if (event.kind !== 'TICKETED_ONLY') {
      throw new BadRequestException('Admin scanner sessions are only for Ticketed Events');
    }

    const now = new Date();
    const existing = await this.prisma.eventScannerSession.findFirst({
      where: {
        eventId,
        isActive: true,
        expiresAt: { gt: now },
      },
      orderBy: { createdAt: 'desc' },
    });

    if (existing) {
      return {
        ...existing,
        scannerUrl: this.buildCommunityScannerUrl(existing.token),
      };
    }

    const admin = await this.prisma.user.findUnique({
      where: { id: adminUserId },
      select: { firstName: true, lastName: true, email: true },
    });

    const eventEnd = getEventEndAt(event);
    const minExpiry = new Date(now.getTime() + 24 * 60 * 60 * 1000);
    const eventExpiry = eventEnd ? new Date(eventEnd.getTime() + 60 * 60 * 1000) : minExpiry;
    const expiresAt = eventExpiry > minExpiry ? eventExpiry : minExpiry;

    const token = randomBytes(32).toString('hex');
    const staffName = admin ? `${admin.firstName} ${admin.lastName}`.trim() || 'Admin Scanner' : 'Admin Scanner';

    const session = await this.prisma.eventScannerSession.create({
      data: {
        eventId,
        staffName,
        staffEmail: admin?.email ?? 'admin@meetday.ai',
        label: 'Admin Gate',
        token,
        expiresAt,
        createdByUserId: adminUserId,
      },
    });

    this.auditLogService.log({
      actorId: adminUserId,
      actorRole: 'ADMIN',
      action: 'SCANNER_SESSION_CREATED',
      entityType: 'SCANNER_SESSION',
      entityId: session.id,
      metadata: { eventId, label: session.label, expiresAt: session.expiresAt },
    });

    return {
      ...session,
      scannerUrl: this.buildCommunityScannerUrl(session.token),
    };
  }

  async getAdminScannerStatus(eventId: string) {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: { id: true, kind: true },
    });
    if (!event) throw new NotFoundException('Event not found');
    if (event.kind !== 'TICKETED_ONLY') {
      throw new BadRequestException('Admin scanner status is only for Ticketed Events');
    }

    const now = new Date();
    const [activeSession, totalIssued, checkedIn] = await Promise.all([
      this.prisma.eventScannerSession.findFirst({
        where: { eventId, isActive: true, expiresAt: { gt: now } },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.orderAttendee.count({
        where: {
          cancelledAt: null,
          orderItem: { order: { eventId, status: 'CONFIRMED' } },
        },
      }),
      this.prisma.orderAttendee.count({
        where: {
          cancelledAt: null,
          checkedInAt: { not: null },
          orderItem: { order: { eventId, status: 'CONFIRMED' } },
        },
      }),
    ]);

    return {
      session: activeSession
        ? {
            ...activeSession,
            scannerUrl: this.buildCommunityScannerUrl(activeSession.token),
          }
        : null,
      stats: {
        totalIssued,
        checkedIn,
        remaining: totalIssued - checkedIn,
      },
    };
  }

  async revokeAdminScannerSessions(adminUserId: string, eventId: string) {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: { id: true, kind: true },
    });
    if (!event) throw new NotFoundException('Event not found');
    if (event.kind !== 'TICKETED_ONLY') {
      throw new BadRequestException('Admin scanner sessions can only be revoked for Ticketed Events');
    }

    const { count } = await this.prisma.eventScannerSession.updateMany({
      where: { eventId, isActive: true },
      data: { isActive: false },
    });

    this.auditLogService.log({
      actorId: adminUserId,
      actorRole: 'ADMIN',
      action: 'SCANNER_SESSION_CREATED',
      entityType: 'EVENT',
      entityId: eventId,
      metadata: { action: 'REVOKED', revokedCount: count },
    });

    return { revokedCount: count };
  }

  async createAdminStaffScannerSession(
    adminUserId: string,
    eventId: string,
    dto: CreateScannerSessionDto,
  ) {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: {
        id: true,
        kind: true,
        title: true,
        eventDate: true,
        endDate: true,
        startTime: true,
        endTime: true,
      },
    });
    if (!event) throw new NotFoundException('Event not found');
    if (event.kind !== 'TICKETED_ONLY') {
      throw new BadRequestException('Admin scanner sessions are only for Ticketed Events');
    }

    const now = new Date();
    const eventEnd = getEventEndAt(event);
    const minExpiry = new Date(now.getTime() + 24 * 60 * 60 * 1000);
    const eventExpiry = eventEnd ? new Date(eventEnd.getTime() + 60 * 60 * 1000) : minExpiry;
    const expiresAt = eventExpiry > minExpiry ? eventExpiry : minExpiry;

    const token = randomBytes(32).toString('hex');
    const staffName = dto.name.trim();
    const staffEmail = dto.email.trim();
    const staffPhone = dto.phone?.trim() || null;
    const label = dto.label?.trim() || null;

    const session = await this.prisma.eventScannerSession.create({
      data: {
        eventId,
        staffName,
        staffEmail,
        staffPhone,
        label,
        token,
        expiresAt,
        createdByUserId: adminUserId,
      },
    });

    this.auditLogService.log({
      actorId: adminUserId,
      actorRole: 'ADMIN',
      action: 'SCANNER_SESSION_CREATED',
      entityType: 'SCANNER_SESSION',
      entityId: session.id,
      metadata: { eventId, staffEmail, label, expiresAt: session.expiresAt },
    });

    const scannerUrl = this.buildCommunityScannerUrl(session.token);

    void this.mailService
      .sendScannerInvite(staffEmail, staffName, event.title, scannerUrl, expiresAt)
      .catch(() => {});

    return {
      ...session,
      checkInCount: 0,
      scannerUrl,
    };
  }

  async listAdminScannerSessions(eventId: string) {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: { id: true, kind: true },
    });
    if (!event) throw new NotFoundException('Event not found');
    if (event.kind !== 'TICKETED_ONLY') {
      throw new BadRequestException('Admin scanner sessions are only for Ticketed Events');
    }

    const sessions = await this.prisma.eventScannerSession.findMany({
      where: { eventId },
      include: { _count: { select: { checkIns: true } } },
      orderBy: { createdAt: 'desc' },
    });

    return sessions.map((s) => ({
      ...s,
      checkInCount: s._count.checkIns,
      scannerUrl: this.buildCommunityScannerUrl(s.token),
    }));
  }

  async deactivateAdminScannerSession(
    adminUserId: string,
    eventId: string,
    sessionId: string,
  ) {
    const session = await this.prisma.eventScannerSession.findUnique({
      where: { id: sessionId },
      include: { event: { select: { id: true, kind: true } } },
    });
    if (!session || session.eventId !== eventId) {
      throw new NotFoundException('Scanner session not found');
    }
    if (session.event.kind !== 'TICKETED_ONLY') {
      throw new BadRequestException('Admin scanner sessions are only for Ticketed Events');
    }
    if (!session.isActive) {
      throw new BadRequestException('Session is already inactive');
    }

    const updated = await this.prisma.eventScannerSession.update({
      where: { id: sessionId },
      data: { isActive: false },
    });

    this.auditLogService.log({
      actorId: adminUserId,
      actorRole: 'ADMIN',
      action: 'SCANNER_SESSION_CREATED',
      entityType: 'SCANNER_SESSION',
      entityId: session.id,
      metadata: { action: 'DEACTIVATED', eventId, staffEmail: session.staffEmail },
    });

    return updated;
  }

  async createScannerSession(hostUserId: string, eventId: string, dto: CreateScannerSessionDto) {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: {
        kind: true,
        title: true,
        eventDate: true,
        endDate: true,
        startTime: true,
        endTime: true,
        hostProfile: { select: { userId: true } },
      },
    });
    if (!event) throw new NotFoundException('Event not found');
    if (event.kind === 'TICKETED_ONLY' || !event.hostProfile || event.hostProfile.userId !== hostUserId)
      throw new ForbiddenException('You do not own this event');

    if (!event.eventDate || !event.endTime) {
      throw new BadRequestException('Event must have a date and end time set before inviting scanner staff');
    }

    if (!parseTimeOfDay(event.endTime)) throw new BadRequestException(`Unrecognised endTime format: "${event.endTime}"`);
    const expiresAt = new Date(getEventEndAt(event)!.getTime() + 60 * 60 * 1000); // 1-hour buffer after event ends

    const token = randomBytes(32).toString('hex');

    const session = await this.prisma.eventScannerSession.create({
      data: {
        eventId,
        staffName: dto.name,
        staffEmail: dto.email,
        staffPhone: dto.phone,
        label: dto.label,
        token,
        expiresAt,
        createdByUserId: hostUserId,
      },
    });

    this.auditLogService.log({
      actorId: hostUserId,
      actorRole: 'HOST',
      action: 'SCANNER_SESSION_CREATED',
      entityType: 'SCANNER_SESSION',
      entityId: session.id,
      metadata: { eventId, staffEmail: dto.email, label: dto.label ?? null, expiresAt: session.expiresAt },
    });

    const appUrl = this.configService.get<string>('frontendUrl');
    const scannerUrl = `${appUrl}/host/scan?token=${token}`;

    void this.mailService
      .sendScannerInvite(dto.email, dto.name, event.title, scannerUrl, expiresAt)
      .catch(() => {});

    return { ...session, scannerUrl };
  }

  async listScannerSessions(hostUserId: string, eventId: string) {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      include: { hostProfile: { select: { userId: true } } },
    });
    if (!event) throw new NotFoundException('Event not found');
    if (event.kind === 'TICKETED_ONLY' || !event.hostProfile || event.hostProfile.userId !== hostUserId)
      throw new ForbiddenException('You do not own this event');

    const sessions = await this.prisma.eventScannerSession.findMany({
      where: { eventId },
      include: { _count: { select: { checkIns: true } } },
      orderBy: { createdAt: 'desc' },
    });

    const appUrl = this.configService.get<string>('frontendUrl');
    return sessions.map((s) => ({
      ...s,
      checkInCount: s._count.checkIns,
      scannerUrl: `${appUrl}/scan?token=${s.token}`,
    }));
  }

  async deactivateScannerSession(hostUserId: string, eventId: string, sessionId: string) {
    const session = await this.prisma.eventScannerSession.findUnique({
      where: { id: sessionId },
      include: { event: { include: { hostProfile: { select: { userId: true } } } } },
    });
    if (!session) throw new NotFoundException('Scanner session not found');
    if (session.eventId !== eventId) throw new NotFoundException('Scanner session not found');
    if (
      session.event.kind === 'TICKETED_ONLY' ||
      !session.event.hostProfile ||
      session.event.hostProfile.userId !== hostUserId
    )
      throw new ForbiddenException('You do not own this event');
    if (!session.isActive) throw new BadRequestException('Session is already inactive');

    return this.prisma.eventScannerSession.update({
      where: { id: sessionId },
      data: { isActive: false },
    });
  }

  async getCheckInStats(hostUserId: string, eventId: string) {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      include: { hostProfile: { select: { userId: true } } },
    });
    if (!event) throw new NotFoundException('Event not found');
    if (event.kind === 'TICKETED_ONLY' || !event.hostProfile || event.hostProfile.userId !== hostUserId)
      throw new ForbiddenException('You do not own this event');

    // Total attendees across all confirmed orders for this event
    const totalCount = await this.prisma.orderAttendee.count({
      where: { orderItem: { order: { eventId, status: 'CONFIRMED' } } },
    });

    const checkedInCount = await this.prisma.orderAttendee.count({
      where: {
        orderItem: { order: { eventId, status: 'CONFIRMED' } },
        checkedInAt: { not: null },
      },
    });

    // Per-session breakdown
    const sessions = await this.prisma.eventScannerSession.findMany({
      where: { eventId },
      include: { _count: { select: { checkIns: true } } },
      orderBy: { id: 'asc' },
    });

    return {
      totalAttendees: totalCount,
      checkedIn: checkedInCount,
      remaining: totalCount - checkedInCount,
      bySession: sessions.map((s) => ({
        id: s.id,
        staffName: s.staffName,
        staffEmail: s.staffEmail,
        label: s.label,
        isActive: s.isActive,
        expiresAt: s.expiresAt,
        checkInCount: s._count.checkIns,
      })),
    };
  }

  // ─── Public scanner endpoints ─────────────────────────────────────────────

  async verifySession(token: string, caller?: ScannerCaller) {
    const session = await this.prisma.eventScannerSession.findUnique({
      where: { token },
      include: {
        event: {
          select: {
            id: true,
            kind: true,
            title: true,
            eventDate: true,
            startTime: true,
            endTime: true,
            venueName: true,
            city: true,
          },
        },
      },
    });

    if (!session) throw new UnauthorizedException('Invalid scanner link');
    if (!session.isActive) throw new GoneException('This scanner link has been deactivated');
    if (session.expiresAt <= new Date()) throw new GoneException('This scanner link has expired');
    await this.assertScannerCallerAuthorized(session, caller);

    return {
      sessionId: session.id,
      staffName: session.staffName,
      label: session.label,
      event: session.event,
    };
  }

  async scanTicket(dto: ScanTicketDto, caller?: ScannerCaller) {
    const session = await this.prisma.eventScannerSession.findUnique({
      where: { token: dto.scannerToken },
      select: { id: true, eventId: true, staffEmail: true, isActive: true, expiresAt: true },
    });

    if (!session) throw new UnauthorizedException('Invalid scanner token');
    if (!session.isActive) throw new GoneException('This scanner session has been deactivated');
    if (session.expiresAt <= new Date()) throw new GoneException('This scanner session has expired');
    await this.assertScannerCallerAuthorized(session, caller);

    const attendee = await this.prisma.orderAttendee.findUnique({
      where: { ticketCode: dto.ticketCode },
      include: {
        scannedBySession: { select: { label: true, staffName: true } },
        orderItem: {
          include: {
            ticket: { select: { name: true } },
            attendees: {
              where: { cancelledAt: null },
              select: { id: true, checkedInAt: true },
              orderBy: { id: 'asc' },
            },
            order: {
              select: {
                bookingId: true,
                eventId: true,
                status: true,
                event: { select: { status: true, kind: true } },
                communityEligibility: {
                  select: {
                    partnerName: true,
                    isPartner: true,
                    hostProfile: { select: { communityName: true, displayName: true } },
                  },
                },
              },
            },
          },
        },
      },
    });

    if (!attendee) throw new NotFoundException('Ticket not found');
    if (attendee.orderItem.order.eventId !== session.eventId)
      throw new BadRequestException('Ticket does not belong to this event');
    if (attendee.orderItem.order.event.status !== 'PUBLISHED')
      throw new BadRequestException('This event has been cancelled');
    if (attendee.orderItem.order.status !== 'CONFIRMED')
      throw new BadRequestException('Ticket order is not confirmed');
    if (attendee.cancelledAt)
      throw new BadRequestException('This ticket has been cancelled');

    const isTicketedOnly = attendee.orderItem.order.event.kind === 'TICKETED_ONLY';
    const communityName = isTicketedOnly ? this.extractCommunityName(attendee.orderItem.order) : null;
    const isPartner = isTicketedOnly && this.isPartnerOrder(attendee.orderItem.order);

    if (attendee.checkedInAt) {
      this.auditLogService.log({
        action: 'DUPLICATE_SCAN_ATTEMPT',
        entityType: 'ORDER',
        entityId: attendee.orderItem.order.eventId,
        metadata: {
          attendeeId: attendee.id,
          ticketCode: dto.ticketCode,
          scannerSessionId: session.id,
          originalCheckedInAt: attendee.checkedInAt,
        },
      });

      const gateName =
        attendee.scannedBySession?.label ??
        attendee.scannedBySession?.staffName ??
        'Unknown gate';

      return {
        alreadyCheckedIn: true,
        checkedInAt: attendee.checkedInAt,
        ticketCodeSuffix: dto.ticketCode.slice(-4),
        gateName,
        ...(isTicketedOnly ? { attendeeName: attendee.fullName, communityName, isPartner } : {}),
        order: this.buildGroupView(attendee.orderItem),
      };
    }

    const checkedInAt = new Date();
    await this.prisma.orderAttendee.update({
      where: { id: attendee.id },
      data: { checkedInAt, scannedBySessionId: session.id },
    });

    // Re-fetch siblings for accurate post-update counts
    const siblings = await this.prisma.orderAttendee.findMany({
      where: { orderItemId: attendee.orderItemId, cancelledAt: null },
      select: { id: true, checkedInAt: true },
      orderBy: { id: 'asc' },
    });

    this.auditLogService.log({
      action: 'TICKET_SCANNED',
      entityType: 'ORDER',
      entityId: attendee.orderItem.order.eventId,
      metadata: {
        attendeeId: attendee.id,
        ticketCode: dto.ticketCode,
        scannerSessionId: session.id,
        ticketName: attendee.orderItem.ticket.name,
      },
    });

    return {
      alreadyCheckedIn: false,
      checkedInAt,
      ...(isTicketedOnly ? { attendeeName: attendee.fullName, communityName, isPartner } : {}),
      order: this.buildGroupView({ ...attendee.orderItem, attendees: siblings }),
    };
  }

  private buildGroupView(orderItem: {
    order: { bookingId: string };
    ticket: { name: string };
    attendees: { id: string; checkedInAt: Date | null }[];
  }) {
    const entries = orderItem.attendees.map((a, i) => ({
      position: i + 1,
      isCheckedIn: !!a.checkedInAt,
    }));
    return {
      bookingCode: orderItem.order.bookingId,
      ticketType: orderItem.ticket.name,
      totalEntries: entries.length,
      checkedInCount: entries.filter((e) => e.isCheckedIn).length,
      entries,
    };
  }

  async getScannerLiveStats(token: string, caller?: ScannerCaller) {
    const session = await this.prisma.eventScannerSession.findUnique({
      where: { token },
      select: {
        id: true,
        eventId: true,
        staffEmail: true,
        isActive: true,
        expiresAt: true,
        event: { select: { kind: true } },
      },
    });

    if (!session) throw new UnauthorizedException('Invalid scanner token');
    if (!session.isActive) throw new GoneException('This scanner session has been deactivated');
    if (session.expiresAt <= new Date()) throw new GoneException('This scanner session has expired');
    await this.assertScannerCallerAuthorized(session, caller);

    const [checkedInThisGate, totalRemaining] = await Promise.all([
      this.prisma.orderAttendee.count({
        where: { scannedBySessionId: session.id, cancelledAt: null },
      }),
      this.prisma.orderAttendee.count({
        where: {
          cancelledAt: null,
          orderItem: { order: { eventId: session.eventId, status: 'CONFIRMED' } },
          checkedInAt: null,
        },
      }),
    ]);

    if (session.event?.kind === 'TICKETED_ONLY') {
      const [totalIssued, checkedIn] = await Promise.all([
        this.prisma.orderAttendee.count({
          where: {
            cancelledAt: null,
            orderItem: { order: { eventId: session.eventId, status: 'CONFIRMED' } },
          },
        }),
        this.prisma.orderAttendee.count({
          where: {
            cancelledAt: null,
            checkedInAt: { not: null },
            orderItem: { order: { eventId: session.eventId, status: 'CONFIRMED' } },
          },
        }),
      ]);
      return { checkedInThisGate, totalRemaining, totalIssued, checkedIn };
    }

    return { checkedInThisGate, totalRemaining };
  }

  async lookupForManualCheckIn(
    token: string,
    params: { bookingId?: string; ticketCode?: string },
    caller?: ScannerCaller,
  ) {
    if (!params.bookingId && !params.ticketCode) {
      throw new BadRequestException('Provide either bookingId or ticketCode');
    }
    if (params.bookingId && params.ticketCode) {
      throw new BadRequestException('Provide only one of bookingId or ticketCode, not both');
    }

    const session = await this.prisma.eventScannerSession.findUnique({
      where: { token },
      select: { id: true, eventId: true, staffEmail: true, isActive: true, expiresAt: true },
    });

    if (!session) throw new UnauthorizedException('Invalid scanner token');
    if (!session.isActive) throw new GoneException('This scanner session has been deactivated');
    if (session.expiresAt <= new Date()) throw new GoneException('This scanner session has expired');
    await this.assertScannerCallerAuthorized(session, caller);

    let orderId: string;
    let matchedAttendeeName: string | undefined;

    if (params.ticketCode) {
      const attendee = await this.prisma.orderAttendee.findUnique({
        where: { ticketCode: params.ticketCode },
        select: { fullName: true, orderItem: { select: { orderId: true } } },
      });
      if (!attendee) throw new NotFoundException('Ticket not found');
      orderId = attendee.orderItem.orderId;
      matchedAttendeeName = attendee.fullName;
    } else {
      const found = await this.prisma.order.findFirst({
        where: { bookingId: params.bookingId, eventId: session.eventId },
        select: { id: true },
      });
      if (!found) throw new NotFoundException('Booking not found for this event');
      orderId = found.id;
    }

    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: {
        bookingId: true,
        eventId: true,
        status: true,
        event: { select: { kind: true } },
        communityEligibility: {
          select: {
            hostProfile: { select: { communityName: true, displayName: true } },
          },
        },
        items: {
          select: {
            id: true,
            ticket: { select: { name: true } },
            attendees: {
              where: { cancelledAt: null },
              select: { id: true, fullName: true, checkedInAt: true },
            },
          },
        },
      },
    });

    if (!order || order.eventId !== session.eventId)
      throw new NotFoundException('Booking not found for this event');

    const isTicketedOnly = order.event?.kind === 'TICKETED_ONLY';
    const communityName = isTicketedOnly ? this.extractCommunityName(order) : null;
    const isPartner = isTicketedOnly && this.isPartnerOrder(order);
    const firstAttendee =
      matchedAttendeeName ?? order.items.flatMap((it) => it.attendees)[0]?.fullName;

    return {
      bookingCode: order.bookingId,
      orderStatus: order.status,
      ...(isTicketedOnly ? { ...(firstAttendee ? { attendeeName: firstAttendee } : {}), communityName, isPartner } : {}),
      items: order.items.map((item) => ({
        orderItemId: item.id,
        ticketType: item.ticket.name,
        totalEntries: item.attendees.length,
        checkedInCount: item.attendees.filter((a) => !!a.checkedInAt).length,
      })),
    };
  }

  async manualCheckIn(dto: { attendeeId: string; scannerToken: string }, caller?: ScannerCaller) {
    const session = await this.prisma.eventScannerSession.findUnique({
      where: { token: dto.scannerToken },
      select: { id: true, eventId: true, staffEmail: true, isActive: true, expiresAt: true },
    });

    if (!session) throw new UnauthorizedException('Invalid scanner token');
    if (!session.isActive) throw new GoneException('This scanner session has been deactivated');
    if (session.expiresAt <= new Date()) throw new GoneException('This scanner session has expired');
    await this.assertScannerCallerAuthorized(session, caller);

    const attendee = await this.prisma.orderAttendee.findUnique({
      where: { id: dto.attendeeId },
      include: {
        orderItem: {
          include: {
            ticket: { select: { name: true } },
            order: {
              select: {
                eventId: true,
                status: true,
                event: { select: { status: true } },
                communityEligibility: {
                  select: {
                    partnerName: true,
                    isPartner: true,
                    hostProfile: { select: { communityName: true, displayName: true } },
                  },
                },
              },
            },
          },
        },
      },
    });

    if (!attendee) throw new NotFoundException('Attendee not found');
    if (attendee.orderItem.order.eventId !== session.eventId)
      throw new BadRequestException('Attendee does not belong to this event');
    if (attendee.orderItem.order.event.status !== 'PUBLISHED')
      throw new BadRequestException('This event has been cancelled');
    if (attendee.orderItem.order.status !== 'CONFIRMED')
      throw new BadRequestException('Ticket order is not confirmed');
    if (attendee.cancelledAt)
      throw new BadRequestException('This ticket has been cancelled');

    const communityName = this.extractCommunityName(attendee.orderItem.order);
    const isPartner = this.isPartnerOrder(attendee.orderItem.order);

    if (attendee.checkedInAt) {
      return {
        alreadyCheckedIn: true,
        checkedInAt: attendee.checkedInAt,
        communityName,
        isPartner,
        attendee: {
          fullName: attendee.fullName,
          ticketName: attendee.orderItem.ticket.name,
          isLead: attendee.isLead,
        },
      };
    }

    const updated = await this.prisma.orderAttendee.update({
      where: { id: attendee.id },
      data: { checkedInAt: new Date(), scannedBySessionId: session.id },
      include: { orderItem: { include: { ticket: { select: { name: true } } } } },
    });

    this.auditLogService.log({
      action: 'TICKET_SCANNED',
      entityType: 'ORDER',
      entityId: attendee.orderItem.order.eventId,
      metadata: {
        attendeeId: attendee.id,
        method: 'manual',
        scannerSessionId: session.id,
        ticketName: updated.orderItem.ticket.name,
      },
    });

    return {
      alreadyCheckedIn: false,
      checkedInAt: updated.checkedInAt,
      communityName,
      isPartner,
      attendee: {
        fullName: updated.fullName,
        ticketName: updated.orderItem.ticket.name,
        isLead: updated.isLead,
      },
    };
  }
}
