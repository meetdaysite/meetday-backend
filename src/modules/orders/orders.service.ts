import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { ConfigService } from '@nestjs/config';
import { InjectQueue } from '@nestjs/bull';
import { Queue } from 'bull';
import { randomBytes } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { EventsVibeService } from '../events/events-vibe.service';
import { CreateOrderDto } from './dto/create-order.dto';
import { ValidateCouponDto } from './dto/validate-coupon.dto';
import { AuditLogService } from '../audit-log/audit-log.service';
import { CommunityMembersService } from '../communities/community-members.service';
import { RedisService } from '../../common/redis/redis.service';
import { RefundsService } from '../refunds/refunds.service';
import { CancelTicketsDto } from '../refunds/dto/cancel-tickets.dto';
import { TicketPdfService } from './ticket-pdf.service';
import { InvoicePdfService } from './invoice-pdf.service';
import { EventsService } from '../events/events.service';
import { Prisma } from '@prisma/client';

async function generateUniqueBookingId(
  check: (id: string) => Promise<boolean>,
  attempts = 10,
): Promise<string> {
  for (let i = 0; i < attempts; i++) {
    const a = randomBytes(2).toString('hex').toUpperCase();
    const b = randomBytes(2).toString('hex').toUpperCase();
    const id = `MDAY-${a}-${b}`;
    if (await check(id)) return id;
  }
  throw new Error('Failed to generate unique booking ID');
}

const PENDING_EXPIRY_MINUTES = 15;
const DEFAULT_TICKETED_HOLD_MINUTES = 10;
const RESEND_EMAIL_COOLDOWN_SECONDS = 60;
const ORDER_IDEM_TTL_SECONDS = 120;
const TICKETED_BASE_FEE_RATE = 0.05;
const TICKETED_GST_RATE = 0.18;

/**
 * Authoritative server-side breakdown for TICKETED_ONLY orders:
 * - Discount deducts from the ticket base price (subtotal).
 * - If paid base price becomes 0 (free tickets or 100% coupon), base fee & GST waive to 0.
 * - Otherwise, Base Fee (5% of pre-discount paid base price) and GST on Base Fee (18% of Base Fee) apply.
 */
function computeTicketedOrderPricing(
  subtotal: number,
  paidSubtotal: number,
  discountAmount: number,
): {
  netSubtotal: number;
  paidNetSubtotal: number;
  platformFee: number;
  taxAmount: number;
  totalAmount: number;
} {
  const netSubtotal = Math.max(0, Math.round((subtotal - discountAmount) * 100) / 100);
  const paidNetSubtotal = Math.max(0, Math.round((paidSubtotal - discountAmount) * 100) / 100);
  if (paidSubtotal <= 0 || paidNetSubtotal <= 0) {
    return { netSubtotal: 0, paidNetSubtotal: 0, platformFee: 0, taxAmount: 0, totalAmount: 0 };
  }
  const platformFee = Math.round(paidSubtotal * TICKETED_BASE_FEE_RATE * 100) / 100;
  const taxAmount = Math.round(platformFee * TICKETED_GST_RATE * 100) / 100;
  const totalAmount = Math.round((netSubtotal + platformFee + taxAmount) * 100) / 100;
  return { netSubtotal, paidNetSubtotal, platformFee, taxAmount, totalAmount };
}

export interface LateCapacityFailureContext {
  orderId: string;
  userId: string;
  amountPaise: number;
  eventTitle: string;
}

export class LateCapacityExhaustedError extends Error {
  constructor(readonly context?: LateCapacityFailureContext) {
    super('Insufficient capacity for late payment confirmation');
  }
}

function sortItemsByTicketId<T extends { ticketId: string }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => a.ticketId.localeCompare(b.ticketId));
}

function isTransientPgLockOrDeadlock(err: unknown): boolean {
  const e = err as { code?: string; meta?: { code?: string }; message?: string } | null;
  const code = e?.code ?? e?.meta?.code;
  if (code === 'P2034' || code === '40P01' || code === '55P03') {
    return true;
  }
  const msg = (e?.message ?? '').toLowerCase();
  return msg.includes('deadlock') || msg.includes('lock timeout') || msg.includes('write conflict');
}

@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notificationsService: NotificationsService,
    private readonly configService: ConfigService,
    @InjectQueue('mail') private readonly mailQueue: Queue,
    private readonly auditLogService: AuditLogService,
    private readonly eventsVibeService: EventsVibeService,
    private readonly communityMembersService: CommunityMembersService,
    private readonly redisService: RedisService,
    private readonly refundsService: RefundsService,
    private readonly ticketPdfService: TicketPdfService,
    private readonly invoicePdfService: InvoicePdfService,
    @Optional() private readonly eventsService?: EventsService,
  ) {}

  async createOrder(
    userId: string,
    dto: CreateOrderDto,
    communityAccessToken?: string,
    emailVerified = false,
    userRoles?: string[],
    idempotencyKey?: string,
    verifiedPhone?: string | null,
  ) {
    const normalizedIdempotencyKey =
      idempotencyKey?.trim() && idempotencyKey.trim().length <= 128
        ? idempotencyKey.trim()
        : null;
    const idempotencyCacheKey = normalizedIdempotencyKey
      ? `order_idem:${userId}:${dto.eventId}:${normalizedIdempotencyKey}`
      : null;

    if (idempotencyCacheKey && typeof this.redisService.get === 'function') {
      const existingOrderId = await this.redisService.get<string>(idempotencyCacheKey).catch(() => null);
      if (existingOrderId) {
        const existingOrder = await this.prisma.order.findUnique({
          where: { id: existingOrderId },
          include: {
            items: {
              include: {
                ticket: { select: { id: true, name: true, price: true } },
                attendees: true,
              },
            },
          },
        });
        if (
          existingOrder &&
          existingOrder.userId === userId &&
          existingOrder.eventId === dto.eventId &&
          (existingOrder.status === 'PENDING_PAYMENT' || existingOrder.status === 'CONFIRMED')
        ) {
          return existingOrder;
        }
      }
    }

    const buyer = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, firstName: true, lastName: true, email: true, phone: true },
    });
    if (!buyer) throw new NotFoundException('User not found');

    const event = await this.prisma.event.findUnique({
      where: { id: dto.eventId },
      select: {
        id: true,
        kind: true,
        status: true,
        eventDate: true,
        endDate: true,
        platformFeeWaived: true,
        hostProfile: {
          select: {
            id: true,
            approvalStatus: true,
            subscriptions: {
              where: { status: 'ACTIVE' },
              select: { lockedFeeRate: true },
              take: 1,
            },
          },
        },
      },
    });

    if (!event) throw new NotFoundException('Event not found');
    if (event.status !== 'PUBLISHED') throw new BadRequestException('Event is not available for booking');

    const isTicketedOnly = event.kind === 'TICKETED_ONLY';
    if (!isTicketedOnly && userRoles && !userRoles.includes('USER')) {
      throw new ForbiddenException('You do not have permission to access this resource.');
    }
    let communityEligibility:
      | {
          id: string;
          eventId: string;
          hostProfileId: string | null;
          isPartner?: boolean;
          isComplimentary?: boolean;
          communityCode: string;
          maxTickets: number | null;
          soldCount: number;
          communityName: string;
          maxQuantityPerOrder: number;
        }
      | null = null;

    let ticketedBuyerProfile: {
      verifiedEmail: string | null;
      verifiedPhone: string | null;
      fullName: string | null;
    } | null = null;

    if (isTicketedOnly) {
      if (!this.eventsService) {
        throw new ForbiddenException('Valid community access token required');
      }
      communityEligibility = await this.eventsService.assertCommunityAccessForOrder(
        event.id,
        communityAccessToken,
      );
      ticketedBuyerProfile = (this.prisma as any).ticketedBuyerProfile?.findUnique
        ? await (this.prisma as any).ticketedBuyerProfile.findUnique({
            where: { userId },
            select: { verifiedEmail: true, verifiedPhone: true, fullName: true },
          })
        : null;

      const effectiveVerifiedEmail =
        ticketedBuyerProfile?.verifiedEmail ?? (emailVerified === true ? buyer.email : null);
      if (!effectiveVerifiedEmail) {
        throw new ForbiddenException('Please verify your email address before purchasing tickets');
      }
      const rawVerifiedPhone = ticketedBuyerProfile?.verifiedPhone ?? verifiedPhone ?? '';
      const normalizedVerifiedPhone = rawVerifiedPhone.trim().replace(/[\s\-()]/g, '');
      if (!normalizedVerifiedPhone || !/^\+[1-9]\d{6,14}$/.test(normalizedVerifiedPhone)) {
        throw new ForbiddenException('Please verify your phone number before purchasing tickets');
      }

      const effectiveEndDate = event.endDate ?? event.eventDate;
      const eventCutoff = effectiveEndDate
        ? new Date(
            Date.UTC(
              effectiveEndDate.getUTCFullYear(),
              effectiveEndDate.getUTCMonth(),
              effectiveEndDate.getUTCDate() + 1,
            ),
          )
        : null;
      if (eventCutoff && eventCutoff <= new Date()) {
        throw new BadRequestException('Event has already passed');
      }
    } else {
      if (event.hostProfile?.approvalStatus === 'SUSPENDED')
        throw new BadRequestException('Event is not available for booking');
      if (event.eventDate && event.eventDate < new Date())
        throw new BadRequestException('Event has already passed');
    }

    const ticketIds = dto.items.map((i) => i.ticketId);
    if (new Set(ticketIds).size !== ticketIds.length) {
      throw new BadRequestException('Duplicate ticket tier in order items');
    }
    const tickets = await this.prisma.eventTicket.findMany({
      where: { id: { in: ticketIds }, eventId: dto.eventId },
    });
    if (tickets.length !== ticketIds.length)
      throw new NotFoundException('One or more tickets not found for this event');

    const ticketMap = new Map(tickets.map((t) => [t.id, t]));
    const now = new Date();
    const totalQuantity = dto.items.reduce((sum, item) => sum + item.quantity, 0);

    if (isTicketedOnly && communityEligibility) {
      if (totalQuantity <= 0) {
        throw new BadRequestException('Order must contain at least one ticket');
      }
      const isPartnerComplimentary =
        Boolean(communityEligibility.isComplimentary && !communityEligibility.hostProfileId);
      if (isPartnerComplimentary) {
        const PARTNER_MAX_PER_PERSON = 2;
        if (totalQuantity > PARTNER_MAX_PER_PERSON) {
          throw new BadRequestException('Only 2 tickets are allowed per person for partner passes');
        }
        const alreadyClaimed = (this.prisma as any).orderItem?.aggregate
          ? await this.prisma.orderItem.aggregate({
              _sum: { quantity: true },
              where: {
                order: {
                  userId,
                  eventId: dto.eventId,
                  communityEligibilityId: communityEligibility.id,
                  status: { in: ['PENDING_PAYMENT', 'CONFIRMED', 'PARTIALLY_REFUNDED'] },
                },
              },
            })
          : null;
        const priorCount = alreadyClaimed?._sum?.quantity ?? 0;
        if (priorCount + totalQuantity > PARTNER_MAX_PER_PERSON) {
          throw new BadRequestException('Only 2 tickets are allowed per person for partner passes');
        }
      }
      if (totalQuantity > communityEligibility.maxQuantityPerOrder) {
        throw new BadRequestException(
          `Maximum ${communityEligibility.maxQuantityPerOrder} tickets allowed per order`,
        );
      }
      if (
        communityEligibility.maxTickets !== null &&
        communityEligibility.soldCount + totalQuantity > communityEligibility.maxTickets
      ) {
        const remaining = Math.max(
          0,
          communityEligibility.maxTickets - communityEligibility.soldCount,
        );
        throw new ConflictException({
          message: 'Not enough tickets remaining for your community allocation',
          available: remaining,
          requested: totalQuantity,
        });
      }
    }

    for (const item of dto.items) {
      const ticket = ticketMap.get(item.ticketId)!;

      if (ticket.saleStartDate && ticket.saleStartDate > now)
        throw new BadRequestException(`Ticket "${ticket.name}" sales have not started yet`);
      if (ticket.saleEndDate && ticket.saleEndDate < now)
        throw new BadRequestException(`Ticket "${ticket.name}" sales have ended`);

      if (ticket.maxPerPerson && item.quantity > ticket.maxPerPerson) {
        throw new BadRequestException(
          `Exceeds maximum tickets per person for "${ticket.name}" (max: ${ticket.maxPerPerson})`,
        );
      }

      if (!isTicketedOnly && item.quantity > 1) {
        const extras = item.groupAttendees?.length ?? 0;
        if (extras !== item.quantity - 1)
          throw new BadRequestException(
            `Provide attendee details for each additional ticket for "${ticket.name}" ` +
              `(need ${item.quantity - 1}, got ${extras})`,
          );
      }
    }

    let resolvedBuyerName = `${buyer.firstName} ${buyer.lastName}`.trim();
    let buyerEmail = buyer.email ?? buyer.phone ?? '';
    let resolvedBuyerPhone: string | null = null;

    if (isTicketedOnly) {
      const trimmedName = dto.buyerName?.trim();
      if (!trimmedName) {
        throw new BadRequestException('Buyer name is required');
      }
      const effectiveVerifiedPhone = (
        ticketedBuyerProfile?.verifiedPhone ??
        verifiedPhone ??
        ''
      )
        .trim()
        .replace(/[\s\-()]/g, '');
      const trimmedPhone = dto.buyerPhone?.trim().replace(/[\s\-()]/g, '') ?? '';
      if (!trimmedPhone || trimmedPhone !== effectiveVerifiedPhone) {
        throw new ForbiddenException('Please verify your phone number before purchasing tickets');
      }
      const effectiveVerifiedEmail =
        ticketedBuyerProfile?.verifiedEmail ?? (emailVerified === true ? buyer.email : null);
      if (!effectiveVerifiedEmail) {
        throw new BadRequestException('Verified account email is required');
      }
      resolvedBuyerName = trimmedName;
      buyerEmail = effectiveVerifiedEmail;
      resolvedBuyerPhone = effectiveVerifiedPhone;
    }

    // Duplicate attendee email check across all group attendees in this order
    if (!isTicketedOnly) {
      const seenEmails = new Set<string>();
      for (const item of dto.items) {
        for (const a of item.groupAttendees ?? []) {
          if (!a.email) continue;
          if (seenEmails.has(a.email))
            throw new BadRequestException(`Duplicate attendee email in order: ${a.email}`);
          seenEmails.add(a.email);
        }
      }
    }

    // Compute subtotals before coupon check (needed for minOrderValue)
    let subtotal = 0;
    let paidSubtotal = 0;
    for (const item of dto.items) {
      const ticket = ticketMap.get(item.ticketId)!;
      const lineTotal = Number(ticket.price) * item.quantity;
      subtotal += lineTotal;
      if (!ticket.isFree) paidSubtotal += lineTotal;
    }

    let coupon: any = null;
    let discountAmount = 0;
    const isComplimentaryPartner =
      isTicketedOnly &&
      Boolean(communityEligibility?.isComplimentary && !communityEligibility?.hostProfileId);
    if (isComplimentaryPartner) {
      discountAmount = subtotal;
    } else if (dto.couponCode?.trim()) {
      const validated = await this.validateCouponForOrder({
        userId,
        eventId: dto.eventId,
        isTicketedOnly,
        communityHostProfileId: communityEligibility?.hostProfileId ?? undefined,
        couponCode: dto.couponCode,
        subtotal,
        now,
      });
      coupon = validated.coupon;
      discountAmount = validated.discountAmount;
    }

    const netSubtotal = Math.round((subtotal - discountAmount) * 100) / 100;
    // Platform fee only applies to paid ticket revenue
    const paidNetSubtotal = Math.max(0, Math.round((paidSubtotal - discountAmount) * 100) / 100);

    let feeRate = 0;
    if (!event.platformFeeWaived && !isTicketedOnly && event.hostProfile) {
      const activeSub = event.hostProfile.subscriptions[0];
      if (activeSub) {
        feeRate = activeSub.lockedFeeRate;
      } else {
        const plan = await this.prisma.subscriptionPlan.findUnique({
          where: { plan: 'DISCOVER' },
          select: { platformFeeRate: true },
        });
        feeRate = plan?.platformFeeRate ?? 0;
      }
    }

    const gstRate = await this.getGstRate();
    const ticketedGstMode = this.getTicketedGstMode();

    // Resolve group attendees to platform accounts by email (social graph identity)
    const groupEmails = isTicketedOnly
      ? []
      : [
          ...new Set(
            dto.items.flatMap((item) => (item.groupAttendees ?? []).map((a) => a.email).filter(Boolean)),
          ),
        ];
    const matchedUsers = groupEmails.length
      ? await this.prisma.user.findMany({
          where: { email: { in: groupEmails } },
          select: { id: true, email: true },
        })
      : [];
    const userIdByEmail = new Map(matchedUsers.map((u) => [u.email!, u.id]));

    const bookingId = await generateUniqueBookingId(async (id) => {
      const existing = await this.prisma.order.findUnique({ where: { bookingId: id }, select: { id: true } });
      return !existing;
    });

    // Atomic capacity increment + order creation
    const sortedItems = sortItemsByTicketId(dto.items);
    let order: any;
    try {
      order = await this.prisma.$transaction(async (tx) => {
        if (typeof (tx as any).$queryRaw === 'function') {
          await (tx as any).$queryRaw`SELECT set_config('lock_timeout', '3000', true) AS lock_timeout`;
          await (tx as any).$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`${userId}:${dto.eventId}`}))::text AS lock_ok`;
        }

        const aggClient = (tx as any).orderItem ?? this.prisma.orderItem;
        for (const item of sortedItems) {
          const ticket = ticketMap.get(item.ticketId)!;
          if (ticket.maxPerPerson) {
            const existing = await aggClient.aggregate({
              where: {
                ticketId: ticket.id,
                order: { userId, status: { in: ['PENDING_PAYMENT', 'CONFIRMED'] } },
              },
              _sum: { quantity: true },
            });
            const existingQty = existing._sum.quantity ?? 0;
            if (existingQty + item.quantity > ticket.maxPerPerson) {
              throw new BadRequestException(
                `You already have ${existingQty} ticket(s) for "${ticket.name}". Maximum allowed: ${ticket.maxPerPerson}`,
              );
            }
          }
        }

        for (const item of sortedItems) {
          const ticket = ticketMap.get(item.ticketId)!;
          const updated = await tx.$executeRaw`
            UPDATE event_tickets
            SET "soldCount" = "soldCount" + ${item.quantity}
            WHERE id = ${ticket.id}
              AND "soldCount" + ${item.quantity} <= "totalCapacity"
              AND ("saleStartDate" IS NULL OR "saleStartDate" <= NOW())
              AND ("saleEndDate" IS NULL OR "saleEndDate" >= NOW())
              AND EXISTS (
                SELECT 1 FROM events e WHERE e.id = "eventId" AND e."status" = 'PUBLISHED'
              )
          `;
          if (updated === 0) {
            const fresh = await tx.eventTicket.findUnique({
              where: { id: ticket.id },
              select: {
                soldCount: true,
                totalCapacity: true,
                saleStartDate: true,
                saleEndDate: true,
                event: { select: { status: true } },
              },
            });
            const txNow = new Date();
            if (fresh?.event && fresh.event.status !== 'PUBLISHED') {
              throw new BadRequestException('Event is no longer available for booking');
            }
            if (fresh?.saleStartDate && fresh.saleStartDate > txNow) {
              throw new BadRequestException(`Ticket "${ticket.name}" sales have not started yet`);
            }
            if (fresh?.saleEndDate && fresh.saleEndDate < txNow) {
              throw new BadRequestException(`Ticket "${ticket.name}" sales have ended`);
            }
            const available = fresh ? Math.max(0, fresh.totalCapacity - fresh.soldCount) : 0;
            throw new ConflictException({
              message: `Not enough tickets available for "${ticket.name}"`,
              available,
              requested: item.quantity,
            });
          }
        }

        if (isTicketedOnly && communityEligibility) {
          const eligibilityUpdated = await tx.$executeRaw`
            UPDATE community_event_eligibilities
            SET "soldCount" = "soldCount" + ${totalQuantity},
                "updatedAt" = NOW()
            WHERE id = ${communityEligibility.id}
              AND "isActive" = true
              AND ("maxTickets" IS NULL OR "soldCount" + ${totalQuantity} <= "maxTickets")
          `;
          if (eligibilityUpdated === 0) {
            const freshElig = await tx.communityEventEligibility.findUnique({
              where: { id: communityEligibility.id },
              select: { maxTickets: true, soldCount: true, isActive: true },
            });
            if (!freshElig || !freshElig.isActive) {
              throw new ForbiddenException('Community access is no longer active');
            }
            const remaining =
              freshElig.maxTickets !== null
                ? Math.max(0, freshElig.maxTickets - freshElig.soldCount)
                : 0;
            throw new ConflictException({
              message: 'Not enough tickets remaining for your community allocation',
              available: remaining,
              requested: totalQuantity,
            });
          }

          // Enforce per-ticket-category community caps in deterministic ticketId order
          for (const item of sortedItems) {
            const ticket = ticketMap.get(item.ticketId)!;
            const capUpdated = await tx.$executeRaw`
              UPDATE community_event_ticket_caps
              SET "soldCount" = "soldCount" + ${item.quantity},
                  "updatedAt" = NOW()
              WHERE "eligibilityId" = ${communityEligibility.id}
                AND "ticketId" = ${ticket.id}
                AND ("maxTickets" IS NULL OR "soldCount" + ${item.quantity} <= "maxTickets")
            `;
            if (capUpdated === 0) {
              const existingCap = (tx as any).communityEventTicketCap?.findUnique
                ? await (tx as any).communityEventTicketCap.findUnique({
                    where: {
                      eligibilityId_ticketId: {
                        eligibilityId: communityEligibility.id,
                        ticketId: ticket.id,
                      },
                    },
                    select: { maxTickets: true, soldCount: true },
                  })
                : null;
              if (existingCap) {
                const remaining =
                  existingCap.maxTickets !== null
                    ? Math.max(0, existingCap.maxTickets - existingCap.soldCount)
                    : 0;
                throw new ConflictException({
                  message: `Not enough tickets remaining in your community allocation for "${ticket.name}"`,
                  available: remaining,
                  requested: item.quantity,
                });
              }
            }
          }
        }

        if (coupon) {
          const couponUpdated = await tx.$executeRaw`
            UPDATE coupons
            SET "usageCount" = "usageCount" + 1
            WHERE id = ${coupon.id}
              AND "isActive" = true
              AND ("validFrom" IS NULL OR "validFrom" <= NOW())
              AND ("validUntil" IS NULL OR "validUntil" >= NOW())
              AND ("maxUsages" IS NULL OR "usageCount" + 1 <= "maxUsages")
          `;
          if (couponUpdated === 0) {
            throw new ConflictException(
              isTicketedOnly ? 'coupon not eligible' : 'Promo code usage limit reached',
            );
          }

          // Re-check per-user limit inside the transaction. The UPDATE above acquires an
          // exclusive row lock on the coupon row, forcing concurrent transactions to serialize
          // here — so by this point any competing order from the same user is already committed
          // and visible to this count.
          if (coupon.maxUsagesPerUser) {
            const userUsage = await tx.order.count({
              where: { userId, couponId: coupon.id, status: { in: ['CONFIRMED', 'PENDING_PAYMENT'] } },
            });
            if (userUsage >= coupon.maxUsagesPerUser)
              throw new ConflictException('You have already used this promo code the maximum number of times');
          }
        }

        // Resolve host fee promo and compute final financials (inside tx for atomicity)
        const promo =
          event.platformFeeWaived || isTicketedOnly || !event.hostProfile
            ? null
            : await this.resolveHostFeePromoInTx(tx, event.hostProfile.id, dto.eventId);

        let finalNetSubtotal = netSubtotal;
        let platformFee = isTicketedOnly ? 0 : Math.round(paidNetSubtotal * feeRate * 100) / 100;
        let taxAmount = 0;
        let totalAmount = 0;

        if (isTicketedOnly) {
          const pricing = computeTicketedOrderPricing(subtotal, paidSubtotal, discountAmount);
          finalNetSubtotal = pricing.netSubtotal;
          platformFee = pricing.platformFee;
          taxAmount = pricing.taxAmount;
          totalAmount = pricing.totalAmount;
        } else {
          if (promo) {
            if (promo.discountType === 'PERCENTAGE') {
              platformFee = Math.round(platformFee * (1 - promo.discountValue / 100) * 100) / 100;
            } else {
              platformFee = Math.round(Math.max(0, platformFee - promo.discountValue) * 100) / 100;
            }
          }
          taxAmount = Math.round((paidNetSubtotal + platformFee) * gstRate * 100) / 100;
          totalAmount = Math.round((netSubtotal + platformFee + taxAmount) * 100) / 100;
        }

        if (isTicketedOnly && resolvedBuyerName) {
          if (
            ticketedBuyerProfile &&
            !ticketedBuyerProfile.fullName &&
            (tx as any).ticketedBuyerProfile?.update
          ) {
            await (tx as any).ticketedBuyerProfile.update({
              where: { userId },
              data: { fullName: resolvedBuyerName.slice(0, 100) },
            });
          }
          if (
            buyer.firstName === 'Meetday' &&
            buyer.lastName === 'User' &&
            (tx as any).user?.update
          ) {
            const nameParts = resolvedBuyerName.split(/\s+/).filter(Boolean);
            if (nameParts.length > 0) {
              await (tx as any).user.update({
                where: { id: userId },
                data: {
                  firstName: nameParts[0].slice(0, 50),
                  lastName: nameParts.slice(1).join(' ').slice(0, 50),
                },
              });
            }
          }
        }

        return tx.order.create({
          data: {
            bookingId,
            userId,
            eventId: dto.eventId,
            communityEligibilityId: communityEligibility?.id ?? null,
            buyerPhone: resolvedBuyerPhone,
            subtotal,
            discountAmount,
            netSubtotal: finalNetSubtotal,
            platformFee,
            taxAmount,
            totalAmount,
            couponId: coupon?.id ?? null,
            hostFeePromoId: promo?.id ?? null,
            items: {
              create: dto.items.map((item, itemIdx) => {
                const ticket = ticketMap.get(item.ticketId)!;
                const attendees = isTicketedOnly
                  ? Array.from({ length: item.quantity }, (_, idx) => ({
                      fullName: resolvedBuyerName,
                      email: buyerEmail,
                      isLead: itemIdx === 0 && idx === 0,
                      userId,
                    }))
                  : [
                      { fullName: resolvedBuyerName, email: buyerEmail, isLead: true, userId },
                      ...(item.groupAttendees ?? []).map((a) => ({
                        fullName: a.fullName,
                        email: a.email,
                        isLead: false,
                        userId: userIdByEmail.get(a.email) ?? null,
                      })),
                    ];
                return {
                  ticketId: item.ticketId,
                  quantity: item.quantity,
                  unitPrice: Number(ticket.price),
                  attendees: {
                    create: attendees,
                  },
                };
              }),
            },
          },
          include: {
            items: {
              include: {
                ticket: { select: { id: true, name: true, price: true } },
                attendees: true,
              },
            },
          },
        });
      });
    } catch (err) {
      if (isTransientPgLockOrDeadlock(err)) {
        throw new ConflictException('High ticket demand right now. Please try again in a moment.');
      }
      throw err;
    }

    if (idempotencyCacheKey && typeof this.redisService.set === 'function') {
      void this.redisService.set(idempotencyCacheKey, order.id, ORDER_IDEM_TTL_SECONDS).catch(() => undefined);
    }

    this.auditLogService.log({
      actorId: userId,
      actorRole: 'ATTENDEE',
      action: 'ORDER_CREATED',
      entityType: 'ORDER',
      entityId: order.id,
      metadata: {
        bookingId: order.bookingId,
        eventId: dto.eventId,
        totalAmount: order.totalAmount,
        ...(communityEligibility ? { communityEligibilityId: communityEligibility.id } : {}),
      },
    });

    return order;
  }

  async validateCoupon(
    userId: string,
    dto: ValidateCouponDto,
    communityAccessToken?: string,
    userRoles?: string[],
  ) {
    const now = new Date();
    const event = await this.prisma.event.findUnique({
      where: { id: dto.eventId },
      select: { id: true, kind: true, status: true },
    });

    const isTicketedOnly = event?.kind === 'TICKETED_ONLY';
    if (!isTicketedOnly && userRoles && !userRoles.includes('USER')) {
      throw new ForbiddenException('You do not have permission to access this resource.');
    }
    let communityEligibility:
      | {
          id: string;
          hostProfileId: string;
          maxQuantityPerOrder: number;
        }
      | null = null;

    if (isTicketedOnly) {
      if (event.status !== 'PUBLISHED') {
        throw new BadRequestException('Event is not available for booking');
      }
      if (!this.eventsService) {
        throw new ForbiddenException('Valid community access token required');
      }
      communityEligibility = await this.eventsService.assertCommunityAccessForOrder(
        event.id,
        communityAccessToken,
      );
    }

    const ticketIds = dto.items.map((i) => i.ticketId);
    if (new Set(ticketIds).size !== ticketIds.length) {
      throw new BadRequestException('Duplicate ticket tier in order items');
    }
    const tickets = await this.prisma.eventTicket.findMany({
      where: { id: { in: ticketIds }, eventId: dto.eventId },
      select: { id: true, price: true, isFree: true },
    });
    const ticketMap = new Map(tickets.map((t) => [t.id, t]));
    for (const item of dto.items) {
      if (!ticketMap.has(item.ticketId))
        throw new BadRequestException(`Ticket ${item.ticketId} not found for this event`);
    }

    let subtotal = 0;
    let paidSubtotal = 0;
    for (const item of dto.items) {
      const ticket = ticketMap.get(item.ticketId)!;
      const lineTotal = Number(ticket.price) * item.quantity;
      subtotal += lineTotal;
      if (!ticket.isFree) paidSubtotal += lineTotal;
    }

    if (!isTicketedOnly) {
      if (!dto.couponCode?.trim()) {
        throw new BadRequestException('Promo code is required');
      }
      const validated = await this.validateCouponForOrder({
        userId,
        eventId: dto.eventId,
        isTicketedOnly: false,
        couponCode: dto.couponCode,
        subtotal,
        now,
      });

      return {
        valid: true,
        couponCode: validated.normalizedCode,
        discountType: validated.coupon.discountType,
        discountValue: validated.coupon.discountValue,
        subtotal,
        discountAmount: validated.discountAmount,
        netSubtotal: Math.round((subtotal - validated.discountAmount) * 100) / 100,
      };
    }

    // TICKETED_ONLY: allows optional couponCode (computes authoritative server breakdown with/without coupon)
    let coupon: any = null;
    let normalizedCode: string | null = null;
    let discountAmount = 0;

    if (dto.couponCode?.trim()) {
      const validated = await this.validateCouponForOrder({
        userId,
        eventId: dto.eventId,
        isTicketedOnly: true,
        communityHostProfileId: communityEligibility?.hostProfileId,
        couponCode: dto.couponCode,
        subtotal,
        now,
      });
      coupon = validated.coupon;
      normalizedCode = validated.normalizedCode;
      discountAmount = validated.discountAmount;
    }

    const { netSubtotal, platformFee, taxAmount, totalAmount } = computeTicketedOrderPricing(
      subtotal,
      paidSubtotal,
      discountAmount,
    );

    return {
      valid: true,
      couponCode: normalizedCode,
      discountType: coupon?.discountType ?? null,
      discountValue: coupon?.discountValue ?? null,
      subtotal,
      discountAmount,
      netSubtotal,
      platformFee,
      taxAmount,
      totalAmount,
      gstMode: 'ADD',
    };
  }

  private async reclaimCancelledOrderInTx(
    tx: Prisma.TransactionClient,
    order: {
      id: string;
      userId: string;
      totalAmount: unknown;
      couponId: string | null;
      communityEligibilityId: string | null;
      event: { status: string; title: string };
      items: Array<{ ticketId: string; quantity: number }>;
    },
    razorpayPaymentId: string,
  ): Promise<void> {
    const amountPaise = Math.round(Number(order.totalAmount ?? 0) * 100);
    const context: LateCapacityFailureContext = {
      orderId: order.id,
      userId: order.userId,
      amountPaise,
      eventTitle: order.event.title,
    };

    if (order.event.status !== 'PUBLISHED') {
      throw new LateCapacityExhaustedError(context);
    }

    for (const item of sortItemsByTicketId(order.items)) {
      const updated = await tx.$executeRaw`
        UPDATE event_tickets
        SET "soldCount" = "soldCount" + ${item.quantity}
        WHERE id = ${item.ticketId}
          AND "soldCount" + ${item.quantity} <= "totalCapacity"
      `;
      if (updated === 0) throw new LateCapacityExhaustedError(context);
    }

    if (order.communityEligibilityId) {
      const totalQty = order.items.reduce((sum, item) => sum + item.quantity, 0);
      if (totalQty > 0) {
        const eligUpdated = await tx.$executeRaw`
          UPDATE community_event_eligibilities
          SET "soldCount" = "soldCount" + ${totalQty},
              "updatedAt" = NOW()
          WHERE id = ${order.communityEligibilityId}
            AND "isActive" = true
            AND ("maxTickets" IS NULL OR "soldCount" + ${totalQty} <= "maxTickets")
        `;
        if (eligUpdated === 0) throw new LateCapacityExhaustedError(context);
      }

      for (const item of sortItemsByTicketId(order.items)) {
        const capUpdated = await tx.$executeRaw`
          UPDATE community_event_ticket_caps
          SET "soldCount" = "soldCount" + ${item.quantity},
              "updatedAt" = NOW()
          WHERE "eligibilityId" = ${order.communityEligibilityId}
            AND "ticketId" = ${item.ticketId}
            AND ("maxTickets" IS NULL OR "soldCount" + ${item.quantity} <= "maxTickets")
        `;
        if (capUpdated === 0) {
          const existingCap = (tx as any).communityEventTicketCap?.findUnique
            ? await (tx as any).communityEventTicketCap.findUnique({
                where: {
                  eligibilityId_ticketId: {
                    eligibilityId: order.communityEligibilityId,
                    ticketId: item.ticketId,
                  },
                },
                select: { maxTickets: true },
              })
            : null;
          if (existingCap) throw new LateCapacityExhaustedError(context);
        }
      }
    }

    if (order.couponId) {
      const couponUpdated = await tx.$executeRaw`
        UPDATE coupons
        SET "usageCount" = "usageCount" + 1
        WHERE id = ${order.couponId}
          AND ("maxUsages" IS NULL OR "usageCount" + 1 <= "maxUsages")
      `;
      if (couponUpdated === 0) throw new LateCapacityExhaustedError(context);
    }

    const claim = await tx.order.updateMany({
      where: { id: order.id, status: 'CANCELLED' },
      data: {
        status: 'CONFIRMED',
        confirmedAt: new Date(),
        cancelledAt: null,
        cancellationReason: null,
        razorpayPaymentId,
      },
    });
    if (claim.count === 0) throw new LateCapacityExhaustedError(context);
  }

  async confirmOrder(orderId: string, userId: string, razorpayPaymentId: string | null) {
    const result = await this.prisma.$transaction(async (tx) => {
      if (typeof (tx as any).$queryRaw === 'function') {
        await (tx as any).$queryRaw`SELECT id FROM orders WHERE id = ${orderId} FOR UPDATE`;
      }

      const order = await tx.order.findUnique({
        where: { id: orderId },
        select: {
          id: true,
          userId: true,
          eventId: true,
          status: true,
          totalAmount: true,
          couponId: true,
          communityEligibilityId: true,
          cancellationReason: true,
          razorpayPaymentId: true,
          event: {
            select: {
              kind: true,
              status: true,
              title: true,
              hostProfile: { select: { userId: true } },
            },
          },
          items: {
            select: {
              ticketId: true,
              quantity: true,
              ticket: { select: { name: true, saleStartDate: true, saleEndDate: true } },
            },
          },
        },
      });

      if (!order) throw new NotFoundException('Order not found');
      if (order.userId !== userId) throw new ForbiddenException('You do not own this order');

      if (order.status === 'CONFIRMED' || order.status === 'PARTIALLY_REFUNDED') {
        const samePayment =
          (razorpayPaymentId && order.razorpayPaymentId === razorpayPaymentId) ||
          (razorpayPaymentId === null &&
            order.razorpayPaymentId === null &&
            Number(order.totalAmount ?? 0) === 0);
        if (samePayment) {
          return {
            confirmedNow: false as const,
            lateRecovered: false,
            eventId: order.eventId,
            event: order.event,
            communityEligibilityId: order.communityEligibilityId,
          };
        }
        throw new BadRequestException(
          `Order is already ${order.status.toLowerCase().replace('_', ' ')}`,
        );
      }

      if (order.status === 'CANCELLED') {
        if (
          razorpayPaymentId !== null &&
          order.event.kind === 'TICKETED_ONLY' &&
          (order.cancellationReason === 'PAYMENT_TIMEOUT' ||
            order.cancellationReason === 'USER_CANCELLED_PENDING')
        ) {
          await this.reclaimCancelledOrderInTx(tx, order, razorpayPaymentId);
          return {
            confirmedNow: true as const,
            lateRecovered: true,
            eventId: order.eventId,
            event: order.event,
            communityEligibilityId: order.communityEligibilityId,
          };
        }
        throw new BadRequestException(
          `Order is already ${order.status.toLowerCase().replace('_', ' ')}`,
        );
      }

      if (order.status !== 'PENDING_PAYMENT') {
        throw new BadRequestException(
          `Order is already ${order.status.toLowerCase().replace('_', ' ')}`,
        );
      }

      if (order.event.status !== 'PUBLISHED') {
        throw new BadRequestException('This event is no longer available');
      }

      const now = new Date();
      for (const item of order.items) {
        const { name, saleStartDate, saleEndDate } = item.ticket;
        if (saleStartDate && saleStartDate > now)
          throw new BadRequestException(`Ticket "${name}" sales have not started yet`);
        if (saleEndDate && saleEndDate < now)
          throw new BadRequestException(`Ticket "${name}" sales have ended`);
      }

      const claimed = await tx.order.updateMany({
        where: { id: orderId, status: 'PENDING_PAYMENT' },
        data: { status: 'CONFIRMED', confirmedAt: new Date(), razorpayPaymentId },
      });
      if (claimed.count === 0) {
        throw new ConflictException('Order confirmation raced with another state change');
      }

      return {
        confirmedNow: true as const,
        lateRecovered: false,
        eventId: order.eventId,
        event: order.event,
        communityEligibilityId: order.communityEligibilityId,
      };
    });

    if (result.confirmedNow) {
      this.firePostConfirmationEffects({
        orderId,
        userId,
        eventId: result.eventId,
        event: result.event,
        communityEligibilityId: result.communityEligibilityId,
        lateRecovered: result.lateRecovered,
      });
    }

    return { message: 'Order confirmed' };
  }

  private firePostConfirmationEffects(params: {
    orderId: string;
    userId: string;
    eventId: string;
    event: {
      kind?: string | null;
      title: string;
      hostProfile?: { userId: string } | null;
    };
    communityEligibilityId?: string | null;
    lateRecovered?: boolean;
  }) {
    const { orderId, userId, eventId, event, communityEligibilityId, lateRecovered } = params;

    this.auditLogService.log({
      actorId: userId,
      actorRole: 'ATTENDEE',
      action: 'ORDER_CONFIRMED',
      entityType: 'ORDER',
      entityId: orderId,
      ...(lateRecovered ? { metadata: { latePaymentRecovered: true } } : {}),
    });

    void this.notificationsService
      .create(userId, 'order_confirmed', 'Booking Confirmed!', 'Your tickets are confirmed. Open your order for QR codes.')
      .catch((err) => this.logger.error('Failed to send order_confirmed notification', err));

    if (event.kind === 'TICKETED_ONLY') {
      void this.mailQueue
        .add(
          'ticket-confirmation',
          { orderId },
          {
            jobId: `ticket-confirmation:${orderId}`,
            attempts: 3,
            backoff: { type: 'exponential', delay: 5000 },
          },
        )
        .catch((err) => this.logger.error('Failed to queue ticket-confirmation mail', err));

      if (communityEligibilityId) {
        void this.mailQueue
          .add(
            'community-ticket-sale',
            { orderId },
            {
              jobId: `community-ticket-sale:${orderId}`,
              attempts: 3,
              backoff: { type: 'exponential', delay: 5000 },
            },
          )
          .catch((err) => this.logger.error('Failed to queue community-ticket-sale mail', err));
      }
    } else {
      if (event.hostProfile?.userId) {
        void this.notificationsService
          .create(
            event.hostProfile.userId,
            'event_new_booking',
            'New booking',
            `Someone booked a ticket for "${event.title}".`,
            { eventId, orderId },
          )
          .catch((err) => this.logger.error('Failed to send event_new_booking notification', err));
      }

      void this.mailQueue
        .add('ticket-confirmation', { orderId })
        .catch((err) => this.logger.error('Failed to queue ticket-confirmation mail', err));

      void this.eventsVibeService.recomputeCrowdPulse(eventId);

      void this.communityMembersService
        .recomputeForEvent(eventId, userId)
        .catch((err) => this.logger.error('Failed to recompute community member event count', err));
    }
  }

  async handleCapturedPaymentWebhook(razorpayOrderId: string, razorpayPaymentId: string) {
    const order = await this.prisma.order.findUnique({
      where: { razorpayOrderId },
      select: {
        id: true,
        userId: true,
        eventId: true,
        status: true,
        cancellationReason: true,
        totalAmount: true,
        couponId: true,
        communityEligibilityId: true,
        event: {
          select: {
            kind: true,
            status: true,
            title: true,
            hostProfile: { select: { userId: true } },
          },
        },
        items: { select: { ticketId: true, quantity: true } },
      },
    });

    if (!order) {
      this.logger.warn(`Webhook payment.captured for unknown razorpayOrderId=${razorpayOrderId}`);
      return { outcome: 'not_found' as const };
    }

    // Payment webhook handling & late-payment recovery/auto-refund apply ONLY to TICKETED_ONLY orders.
    if (order.event.kind !== 'TICKETED_ONLY') {
      return { outcome: 'ignored_host_event' as const, orderId: order.id };
    }

    if (
      order.status === 'CONFIRMED' ||
      order.status === 'PARTIALLY_REFUNDED' ||
      order.status === 'REFUNDED'
    ) {
      return { outcome: 'already_confirmed' as const, orderId: order.id };
    }

    if (order.status === 'PENDING_PAYMENT') {
      try {
        await this.confirmOrder(order.id, order.userId, razorpayPaymentId);
        return { outcome: 'confirmed' as const, orderId: order.id };
      } catch (err) {
        if (err instanceof LateCapacityExhaustedError && err.context) {
          return {
            outcome: 'late_no_capacity' as const,
            ...err.context,
          };
        }
        if (err instanceof BadRequestException && err.message.includes('already confirmed')) {
          return { outcome: 'already_confirmed' as const, orderId: order.id };
        }
        throw err;
      }
    }

    // Order is CANCELLED (PAYMENT_TIMEOUT or USER_CANCELLED_PENDING). Re-confirm if capacity still holds, otherwise refund.
    const amountPaise = Math.round(Number(order.totalAmount) * 100);
    const eligibleForLateRecovery =
      order.cancellationReason === 'PAYMENT_TIMEOUT' ||
      order.cancellationReason === 'USER_CANCELLED_PENDING';
    if (!eligibleForLateRecovery || order.event.status !== 'PUBLISHED') {
      return {
        outcome: 'late_no_capacity' as const,
        orderId: order.id,
        userId: order.userId,
        amountPaise,
        eventTitle: order.event.title,
      };
    }

    try {
      await this.prisma.$transaction(async (tx) => {
        if (typeof (tx as any).$queryRaw === 'function') {
          await (tx as any).$queryRaw`SELECT id FROM orders WHERE id = ${order.id} FOR UPDATE`;
        }
        await this.reclaimCancelledOrderInTx(tx, order, razorpayPaymentId);
      });

      this.firePostConfirmationEffects({
        orderId: order.id,
        userId: order.userId,
        eventId: order.eventId,
        event: order.event,
        communityEligibilityId: order.communityEligibilityId,
        lateRecovered: true,
      });

      return { outcome: 'reconfirmed' as const, orderId: order.id };
    } catch (err) {
      if (err instanceof LateCapacityExhaustedError) {
        return {
          outcome: 'late_no_capacity' as const,
          orderId: order.id,
          userId: order.userId,
          amountPaise,
          eventTitle: order.event.title,
        };
      }
      throw err;
    }
  }

  async getOrderTickets(orderId: string, userId: string) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        bookingId: true,
        userId: true,
        status: true,
        totalAmount: true,
        ticketEmailSentAt: true,
        user: { select: { email: true } },
        event: {
          select: {
            id: true,
            title: true,
            eventDate: true,
            endDate: true,
            startTime: true,
            endTime: true,
            venueName: true,
            city: true,
          },
        },
        items: {
          select: {
            id: true,
            quantity: true,
            unitPrice: true,
            ticket: { select: { id: true, name: true } },
            attendees: {
              where: { cancelledAt: null },
              orderBy: { isLead: 'desc' },
              select: {
                id: true,
                fullName: true,
                email: true,
                ticketCode: true,
                isLead: true,
                checkedInAt: true,
              },
            },
          },
        },
      },
    });

    if (!order) throw new NotFoundException('Order not found');
    if (order.userId !== userId) throw new ForbiddenException('You do not own this order');
    if (order.status !== 'CONFIRMED' && order.status !== 'PARTIALLY_REFUNDED') {
      throw new BadRequestException('Tickets are only available for confirmed orders');
    }

    const tickets = order.items.flatMap((item) =>
      item.attendees.map((attendee) => ({
        id: attendee.id,
        ticketCode: attendee.ticketCode,
        tierName: item.ticket.name,
        attendeeName: attendee.fullName,
        isLead: attendee.isLead,
        checkedInAt: attendee.checkedInAt,
      })),
    );

    const buyerEmail =
      order.items.flatMap((i) => i.attendees).find((a) => a.email)?.email ??
      order.user.email ??
      null;

    return {
      orderId: order.id,
      bookingId: order.bookingId,
      status: order.status,
      buyerEmail,
      ticketEmailSentAt: order.ticketEmailSentAt,
      event: order.event,
      tickets,
    };
  }

  async resendTicketEmail(orderId: string, userId: string) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        userId: true,
        status: true,
        event: { select: { kind: true } },
        user: { select: { email: true } },
      },
    });

    if (!order) throw new NotFoundException('Order not found');
    if (order.userId !== userId) throw new ForbiddenException('You do not own this order');
    if (order.status !== 'CONFIRMED' && order.status !== 'PARTIALLY_REFUNDED') {
      throw new BadRequestException('Confirmation emails can only be resent for confirmed orders');
    }
    if (!order.user.email) {
      throw new BadRequestException('No email address is associated with this order');
    }

    const cooldownKey = `ticket_resend:${userId}:${orderId}`;
    const existing = await this.redisService.get<number>(cooldownKey);
    if (existing !== null) {
      const ttl = await this.redisService.ttl(cooldownKey);
      const retryAfterSeconds = ttl > 0 ? ttl : RESEND_EMAIL_COOLDOWN_SECONDS;
      throw new HttpException(
        {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          message: `Please wait ${retryAfterSeconds} seconds before requesting another email.`,
          retryAfterSeconds,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    await this.redisService.set(cooldownKey, 1, RESEND_EMAIL_COOLDOWN_SECONDS);

    await this.mailQueue.add(
      'ticket-confirmation',
      { orderId, resend: true },
      {
        jobId: `ticket-resend:${orderId}:${Date.now()}`,
        attempts: 3,
        backoff: { type: 'exponential', delay: 5000 },
      },
    );

    return {
      message: `Confirmation email queued for ${order.user.email}`,
      cooldownSeconds: RESEND_EMAIL_COOLDOWN_SECONDS,
    };
  }

  async recordLatePaymentRefund(params: {
    orderId: string;
    userId: string;
    razorpayPaymentId: string;
    amountPaise: number;
    eventTitle: string;
    razorpayRefundId?: string | null;
    failureReason?: string | null;
  }) {
    const succeeded = !!params.razorpayRefundId;
    await this.prisma.$transaction(async (tx) => {
      await tx.refund.create({
        data: {
          orderId: params.orderId,
          status: succeeded ? 'COMPLETED' : 'FAILED',
          totalAmount: params.amountPaise,
          platformFeeRefunded: true,
          reason: 'ADMIN_OVERRIDE',
          razorpayRefundId: params.razorpayRefundId ?? null,
          failureReason: params.failureReason ?? null,
          ...(succeeded ? { completedAt: new Date() } : { failedAt: new Date() }),
        },
      });

      await tx.order.update({
        where: { id: params.orderId },
        data: {
          razorpayPaymentId: params.razorpayPaymentId,
          ...(succeeded
            ? { status: 'REFUNDED' }
            : { cancellationReason: 'LATE_PAYMENT_REFUND_FAILED' }),
        },
      });
    });

    this.auditLogService.log({
      actorId: params.userId,
      actorRole: 'SYSTEM',
      action: succeeded ? 'REFUND_COMPLETED' : 'REFUND_FAILED',
      entityType: 'ORDER',
      entityId: params.orderId,
      metadata: {
        reason: 'LATE_PAYMENT_CAPACITY_EXHAUSTED',
        razorpayPaymentId: params.razorpayPaymentId,
        razorpayRefundId: params.razorpayRefundId ?? null,
        amountPaise: params.amountPaise,
      },
    });

    if (succeeded) {
      const amountRupees = params.amountPaise / 100;
      void this.notificationsService
        .create(
          params.userId,
          'refund_completed',
          'Automatic Refund Processed',
          `Your late payment of ₹${amountRupees.toFixed(2)} for "${params.eventTitle}" was refunded automatically because tickets sold out before confirmation.`,
          { orderId: params.orderId },
        )
        .catch((err) => this.logger.error('Failed to send late-payment refund notification', err));
    }
  }

  async mockConfirm(orderId: string, userId: string) {
    if (this.configService.get<string>('NODE_ENV') === 'production')
      throw new ForbiddenException('Mock confirm is not available in production');
    return this.confirmOrder(orderId, userId, 'mock');
  }

  async confirmFreeOrder(orderId: string, userId: string) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { id: true, userId: true, totalAmount: true, status: true },
    });
    if (!order) throw new NotFoundException('Order not found');
    if (order.userId !== userId) throw new ForbiddenException('You do not own this order');
    if (order.status !== 'PENDING_PAYMENT')
      throw new BadRequestException(`Order is already ${order.status.toLowerCase().replace('_', ' ')}`);
    if (Number(order.totalAmount) !== 0)
      throw new BadRequestException('This order requires payment — use POST /payments/initiate');
    return this.confirmOrder(orderId, userId, null);
  }

  async getMyOrders(userId: string, page = 1, limit = 20) {
    const [orders, total] = await Promise.all([
      this.prisma.order.findMany({
        where: { userId },
        select: {
          id: true,
          status: true,
          subtotal: true,
          platformFee: true,
          taxAmount: true,
          discountAmount: true,
          totalAmount: true,
          confirmedAt: true,
          cancelledAt: true,
          createdAt: true,
          event: {
            select: {
              id: true,
              title: true,
              eventDate: true,
              startTime: true,
              venueName: true,
              city: true,
            },
          },
          items: {
            select: {
              id: true,
              quantity: true,
              unitPrice: true,
              ticket: { select: { id: true, name: true } },
              _count: { select: { attendees: true } },
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.order.count({ where: { userId } }),
    ]);

    return { orders, total, page, limit };
  }

  async getOrderById(orderId: string, userId: string) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: {
        event: {
          select: {
            id: true,
            title: true,
            eventDate: true,
            startTime: true,
            endTime: true,
            venueName: true,
            fullAddress: true,
            city: true,
          },
        },
        coupon: { select: { code: true, discountType: true, discountValue: true } },
        items: {
          include: {
            ticket: { select: { id: true, name: true, description: true } },
            attendees: true,
          },
        },
      },
    });

    if (!order) throw new NotFoundException('Order not found');
    if (order.userId !== userId) throw new ForbiddenException('You do not own this order');

    return order;
  }

  // Returns a presigned URL to download the ticket PDF. Only the buyer may
  // download, and only once the order holds valid tickets (confirmed, possibly
  // partially refunded). The PDF is lazily generated on first access if needed.
  async getTicketDownloadUrl(orderId: string, userId: string) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { userId: true, status: true },
    });
    if (!order) throw new NotFoundException('Order not found');
    if (order.userId !== userId) throw new ForbiddenException('You do not own this order');
    if (order.status !== 'CONFIRMED' && order.status !== 'PARTIALLY_REFUNDED') {
      throw new BadRequestException('Tickets are only available for confirmed orders');
    }

    const url = await this.ticketPdfService.getDownloadUrl(orderId);
    return { url };
  }

  // Returns a presigned URL to download the tax invoice. Same access rules as the
  // ticket download: buyer-only, and only for orders holding valid tickets.
  async getInvoiceDownloadUrl(orderId: string, userId: string) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { userId: true, status: true },
    });
    if (!order) throw new NotFoundException('Order not found');
    if (order.userId !== userId) throw new ForbiddenException('You do not own this order');
    if (order.status !== 'CONFIRMED' && order.status !== 'PARTIALLY_REFUNDED') {
      throw new BadRequestException('Invoices are only available for confirmed orders');
    }

    const url = await this.invoicePdfService.getDownloadUrl(orderId);
    return { url };
  }

  async cancelTickets(orderId: string, userId: string, dto: CancelTicketsDto) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { id: true, userId: true, eventId: true, status: true },
    });
    if (!order) throw new NotFoundException('Order not found');
    if (order.userId !== userId) throw new ForbiddenException('You do not own this order');
    if (order.status !== 'CONFIRMED' && order.status !== 'PARTIALLY_REFUNDED')
      throw new BadRequestException('Only confirmed orders can have tickets cancelled');

    const refund = await this.refundsService.initiateCancellation(orderId, dto.items, 'USER_CANCELLED', userId);

    void this.communityMembersService
      .recomputeForEvent(order.eventId, userId)
      .catch((err) => this.logger.error('Failed to recompute community member event count', err));

    return { message: 'Cancellation initiated', refundId: refund.id, refundAmountPaise: refund.totalAmount };
  }

  // Convenience: cancel every active ticket in the order in one call
  async cancelOrder(orderId: string, userId: string) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: {
        items: {
          include: {
            attendees: { where: { cancelledAt: null }, select: { id: true } },
          },
        },
      },
    });
    if (!order) throw new NotFoundException('Order not found');
    if (order.userId !== userId) throw new ForbiddenException('You do not own this order');
    if (order.status !== 'CONFIRMED' && order.status !== 'PARTIALLY_REFUNDED')
      throw new BadRequestException('Only confirmed orders can be cancelled');

    const items = order.items
      .map((item) => ({
        orderItemId: item.id,
        quantity: item.quantity - item.cancelledCount,
        attendeeIds: item.attendees.map((a) => a.id),
      }))
      .filter((i) => i.quantity > 0 && i.attendeeIds.length > 0);

    if (items.length === 0)
      throw new BadRequestException('No active tickets remaining on this order');

    return this.cancelTickets(orderId, userId, { items });
  }

  async cancelPendingOrder(orderId: string, userId: string) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        userId: true,
        status: true,
        couponId: true,
        communityEligibilityId: true,
        items: { select: { ticketId: true, quantity: true } },
      },
    });
    if (!order) throw new NotFoundException('Order not found');
    if (order.userId !== userId) throw new ForbiddenException('You do not own this order');
    if (order.status === 'CANCELLED') return { message: 'Order hold already released' };
    if (order.status !== 'PENDING_PAYMENT') {
      throw new BadRequestException('Only pending unpaid orders can be released here');
    }

    const released = await this.releasePendingOrderInTx(order, 'USER_CANCELLED_PENDING');
    if (!released) {
      throw new BadRequestException('Order could no longer be cancelled');
    }

    this.auditLogService.log({
      actorId: userId,
      actorRole: 'ATTENDEE',
      action: 'ORDER_CANCELLED',
      entityType: 'ORDER',
      entityId: orderId,
      metadata: { reason: 'USER_CANCELLED_PENDING' },
    });

    return { message: 'Order hold released' };
  }

  getHoldMinutes(eventKind?: string | null): number {
    if (eventKind === 'TICKETED_ONLY') {
      const configured = Number(this.configService.get<number>('ticketing.holdMinutes'));
      return Number.isFinite(configured) && configured >= 1 ? configured : DEFAULT_TICKETED_HOLD_MINUTES;
    }
    return PENDING_EXPIRY_MINUTES;
  }

  isHoldExpired(createdAt: Date, eventKind?: string | null): boolean {
    const holdMinutes = this.getHoldMinutes(eventKind);
    return createdAt.getTime() <= Date.now() - holdMinutes * 60 * 1000;
  }

  async releaseExpiredPendingOrder(orderId: string): Promise<boolean> {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        status: true,
        couponId: true,
        communityEligibilityId: true,
        items: { select: { ticketId: true, quantity: true } },
      },
    });
    if (!order || order.status !== 'PENDING_PAYMENT') return false;
    return this.releasePendingOrderInTx(order, 'PAYMENT_TIMEOUT');
  }

  @Cron(CronExpression.EVERY_MINUTE)
  async expirePendingOrders() {
    const hasTryLock = typeof (this.redisService as any).tryAcquireLock === 'function';
    let lockToken: string | null = null;
    if (hasTryLock) {
      const lockRes = await this.redisService.tryAcquireLock('cron:expire_pending_orders', 50_000);
      if (lockRes.status === 'busy') {
        // Another instance holds the expiry sweep lock
        return;
      }
      if (lockRes.status === 'acquired') {
        lockToken = lockRes.token;
      }
    }

    try {
      const hostCutoff = new Date(Date.now() - PENDING_EXPIRY_MINUTES * 60 * 1000);
      const ticketedCutoff = new Date(
        Date.now() - this.getHoldMinutes('TICKETED_ONLY') * 60 * 1000,
      );
      const expired = await this.prisma.order.findMany({
        where: {
          status: 'PENDING_PAYMENT',
          OR: [
            { createdAt: { lt: ticketedCutoff }, event: { kind: 'TICKETED_ONLY' } },
            { createdAt: { lt: hostCutoff }, event: { kind: 'HOST_EVENT' } },
          ],
        },
        orderBy: { createdAt: 'asc' },
        take: 200,
        select: {
          id: true,
          couponId: true,
          communityEligibilityId: true,
          items: { select: { ticketId: true, quantity: true } },
        },
      });

      for (const order of expired) {
        try {
          await this.releasePendingOrderInTx(order, 'PAYMENT_TIMEOUT');
        } catch (err) {
          this.logger.error(`Failed to expire order ${order.id}`, err);
        }
      }

      if (expired.length > 0) this.logger.log(`Expired ${expired.length} pending order(s)`);
    } finally {
      if (lockToken && typeof (this.redisService as any).releaseLock === 'function') {
        await this.redisService.releaseLock('cron:expire_pending_orders', lockToken);
      }
    }
  }

  private async releasePendingOrderInTx(
    order: {
      id: string;
      couponId: string | null;
      communityEligibilityId: string | null;
      items: { ticketId: string; quantity: number }[];
    },
    cancellationReason: string,
  ): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      if (typeof (tx as any).$queryRaw === 'function') {
        await (tx as any).$queryRaw`SELECT id FROM orders WHERE id = ${order.id} FOR UPDATE`;
      }

      const updated = await tx.order.updateMany({
        where: { id: order.id, status: 'PENDING_PAYMENT' },
        data: { status: 'CANCELLED', cancelledAt: new Date(), cancellationReason },
      });
      if (updated.count === 0) return false;

      for (const item of sortItemsByTicketId(order.items)) {
        await tx.$executeRaw`
          UPDATE event_tickets
          SET "soldCount" = GREATEST("soldCount" - ${item.quantity}, 0)
          WHERE id = ${item.ticketId}
        `;
      }

      if (order.communityEligibilityId) {
        const totalQty = order.items.reduce((sum, item) => sum + item.quantity, 0);
        if (totalQty > 0) {
          await tx.$executeRaw`
            UPDATE community_event_eligibilities
            SET "soldCount" = GREATEST("soldCount" - ${totalQty}, 0),
                "updatedAt" = NOW()
            WHERE id = ${order.communityEligibilityId}
          `;
        }
        for (const item of sortItemsByTicketId(order.items)) {
          await tx.$executeRaw`
            UPDATE community_event_ticket_caps
            SET "soldCount" = GREATEST("soldCount" - ${item.quantity}, 0),
                "updatedAt" = NOW()
            WHERE "eligibilityId" = ${order.communityEligibilityId}
              AND "ticketId" = ${item.ticketId}
          `;
        }
      }

      if (order.couponId) {
        await tx.$executeRaw`
          UPDATE coupons
          SET "usageCount" = GREATEST("usageCount" - 1, 0)
          WHERE id = ${order.couponId}
        `;
      }

      return true;
    });
  }

  private getTicketedGstMode(): 'INCLUSIVE' | 'ADD' {
    return this.configService.get<string>('ticketing.gstMode') === 'ADD' ? 'ADD' : 'INCLUSIVE';
  }

  private async getGstRate(): Promise<number> {
    const cachedGst = await this.redisService.get<number>('platform_config:gst_rate');
    if (cachedGst !== null) return cachedGst;
    const config = await this.prisma.platformConfig.findUnique({ where: { key: 'gst_rate' } });
    const gstRate = config ? parseFloat(config.value) : 0.18;
    await this.redisService.set('platform_config:gst_rate', gstRate, 300);
    return gstRate;
  }

  private async validateCouponForOrder(params: {
    userId: string;
    eventId: string;
    isTicketedOnly: boolean;
    communityHostProfileId?: string;
    couponCode: string;
    subtotal: number;
    now: Date;
  }) {
    const normalizedCode = params.isTicketedOnly
      ? params.couponCode.trim().toUpperCase()
      : params.couponCode;

    const coupon = await this.prisma.coupon.findUnique({
      where: { code: normalizedCode },
      select: {
        id: true,
        target: true,
        discountType: true,
        discountValue: true,
        minOrderValue: true,
        maxDiscountAmount: true,
        isActive: true,
        validFrom: true,
        validUntil: true,
        maxUsages: true,
        usageCount: true,
        maxUsagesPerUser: true,
        eventId: true,
        ...(params.isTicketedOnly && params.communityHostProfileId
          ? {
              communityEligibilities: {
                where: { hostProfileId: params.communityHostProfileId },
                select: { id: true },
              },
            }
          : {}),
      },
    });

    if (params.isTicketedOnly) {
      const communityLinks = (coupon as { communityEligibilities?: { id: string }[] } | null)
        ?.communityEligibilities;
      if (
        !coupon ||
        !coupon.isActive ||
        coupon.target !== 'ATTENDEE' ||
        coupon.eventId !== params.eventId ||
        !communityLinks ||
        communityLinks.length === 0
      ) {
        throw new BadRequestException('coupon not eligible');
      }
      if (coupon.validFrom && coupon.validFrom > params.now)
        throw new BadRequestException('coupon not eligible');
      if (coupon.validUntil && coupon.validUntil < params.now)
        throw new BadRequestException('coupon not eligible');
      if (coupon.maxUsages !== null && coupon.usageCount >= coupon.maxUsages)
        throw new BadRequestException('coupon not eligible');
    } else {
      if (!coupon || !coupon.isActive)
        throw new BadRequestException('Invalid or inactive promo code');
      if (coupon.target !== 'ATTENDEE')
        throw new BadRequestException('This promo code is not valid for ticket purchases');
      if (coupon.validFrom && coupon.validFrom > params.now)
        throw new BadRequestException('Promo code is not yet active');
      if (coupon.validUntil && coupon.validUntil < params.now)
        throw new BadRequestException('Promo code has expired');
      if (coupon.maxUsages !== null && coupon.usageCount >= coupon.maxUsages)
        throw new BadRequestException('Promo code usage limit reached');
      if (coupon.eventId && coupon.eventId !== params.eventId)
        throw new BadRequestException('Promo code is not valid for this event');
    }

    if (coupon.maxUsagesPerUser) {
      const userUsage = await this.prisma.order.count({
        where: {
          userId: params.userId,
          couponId: coupon.id,
          status: { in: ['CONFIRMED', 'PENDING_PAYMENT'] },
        },
      });
      if (userUsage >= coupon.maxUsagesPerUser) {
        throw new BadRequestException(
          params.isTicketedOnly
            ? 'coupon not eligible'
            : 'You have already used this promo code the maximum number of times',
        );
      }
    }

    if (coupon.minOrderValue !== null && params.subtotal < coupon.minOrderValue) {
      throw new BadRequestException(
        `A minimum order value of ₹${coupon.minOrderValue} is required to use this promo code`,
      );
    }

    let discountAmount =
      coupon.discountType === 'PERCENTAGE'
        ? params.subtotal * (coupon.discountValue / 100)
        : Math.min(coupon.discountValue, params.subtotal);

    if (coupon.maxDiscountAmount !== null) {
      discountAmount = Math.min(discountAmount, coupon.maxDiscountAmount);
    }

    discountAmount = Math.round(discountAmount * 100) / 100;

    return { coupon, normalizedCode, discountAmount };
  }

  private async resolveHostFeePromoInTx(
    tx: Prisma.TransactionClient,
    hostProfileId: string,
    eventId: string,
  ): Promise<{ id: string; discountType: string; discountValue: number } | null> {
    const now = new Date();

    // Idempotent: if this event already has a promo usage, reuse the same promo
    const existingUsage = await tx.hostFeePromoUsage.findFirst({
      where: { eventId },
      select: { promo: { select: { id: true, discountType: true, discountValue: true } } },
    });
    if (existingUsage) return existingUsage.promo;

    // Find an active promo for this host
    const promo = await tx.hostFeePromo.findFirst({
      where: {
        hostProfileId,
        isActive: true,
        AND: [
          { OR: [{ validFrom: null }, { validFrom: { lte: now } }] },
          { OR: [{ validUntil: null }, { validUntil: { gte: now } }] },
        ],
      },
      select: { id: true, discountType: true, discountValue: true, maxEvents: true, eventsApplied: true },
    });

    if (!promo) return null;
    if (promo.maxEvents !== null && promo.eventsApplied >= promo.maxEvents) return null;

    await tx.hostFeePromoUsage.create({ data: { promoId: promo.id, eventId } });
    await tx.hostFeePromo.update({ where: { id: promo.id }, data: { eventsApplied: { increment: 1 } } });

    return promo;
  }
}
