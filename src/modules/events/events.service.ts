import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';
import { EventKind, EventStatus, MediaType, Prisma, Visibility } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { StorageService } from '../../common/storage/storage.service';
import { NotificationsService } from '../notifications/notifications.service';
import { CreateEventDto } from './dto/create-event.dto';
import { UpdatePublishedEventDto } from './dto/update-published-event.dto';
import { applyEventChanges, EventChanges } from './event-changes.util';
import { APPROVED_EVENT_STATUSES, deriveEventStatus, hasEventEnded } from './event-time.util';
import { ListMyEventsQueryDto } from './dto/list-my-events-query.dto';
import { BrowseEventsQueryDto } from './dto/browse-events-query.dto';
import { CancelEventDto } from './dto/cancel-event.dto';
import { ListSavedEventsQueryDto } from './dto/list-saved-events-query.dto';
import { AuditLogService } from '../audit-log/audit-log.service';
import { RedisService } from '../../common/redis/redis.service';
import { RefundsService } from '../refunds/refunds.service';

const EVENT_DETAIL_INCLUDE = {
  tickets: true,
  refundPolicy: true,
  category: { select: { id: true, name: true } },
  hostProfile: { select: { id: true, displayName: true } },
};

@Injectable()
export class EventsService {
  private readonly logger = new Logger(EventsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storageService: StorageService,
    private readonly notificationsService: NotificationsService,
    private readonly auditLogService: AuditLogService,
    private readonly redisService: RedisService,
    private readonly refundsService: RefundsService,
    @Optional() private readonly configService?: ConfigService,
  ) {}

  private async withSignedMedia<T extends { media: Array<{ url: string }> }>(
    obj: T,
  ): Promise<Omit<T, 'media'> & { media: Array<T['media'][number] & { key: string }> }> {
    const signed = await Promise.all(
      // Expose the raw storage `key` alongside the signed `url`: the host needs each existing item's
      // key to echo back when editing media (the media contract is a full-set replace by key).
      obj.media.map(async (m) => ({ ...m, key: m.url, url: await this.storageService.getPresignedDownloadUrl(m.url) })),
    );
    return { ...obj, media: signed };
  }

  async createEvent(userId: string, dto: CreateEventDto) {
    const hostProfile = await this.prisma.hostProfile.findUnique({
      where: { userId },
      select: { id: true, approvalStatus: true },
    });
    if (!hostProfile) throw new NotFoundException('Host profile not found');
    if (hostProfile.approvalStatus !== 'APPROVED')
      throw new ForbiddenException('Host must be approved to create events');

    if (dto.categoryId) {
      const category = await this.prisma.category.findFirst({
        where: { id: dto.categoryId, isActive: true },
        select: { id: true },
      });
      if (!category) throw new NotFoundException('Category not found or inactive');
    }

    if (dto.isFree && dto.tickets?.some((t) => (t.price ?? 0) !== 0))
      throw new BadRequestException('All ticket prices must be 0 for a free event');

    if (dto.endDate && dto.eventDate && new Date(dto.endDate) < new Date(dto.eventDate))
      throw new BadRequestException('endDate cannot be before eventDate');

    const event = await this.prisma.$transaction(async (tx) => {
      return tx.event.create({
        data: {
          hostProfileId: hostProfile.id,
          categoryId: dto.categoryId,
          title: dto.title,
          description: dto.description,
          eventType: dto.eventType,
          languages: dto.languages ?? [],
          tags: dto.tags ?? [],
          eventDate: dto.eventDate ? new Date(dto.eventDate) : null,
          endDate: dto.endDate ? new Date(dto.endDate) : null,
          startTime: dto.startTime,
          endTime: dto.endTime,
          venueName: dto.venueName,
          fullAddress: dto.fullAddress,
          city: dto.city,
          latitude: dto.latitude,
          longitude: dto.longitude,
          whatToExpect: dto.whatToExpect ?? [],
          whoShouldAttend: dto.whoShouldAttend ?? [],
          visibility: dto.visibility ?? Visibility.PUBLIC,
          ageRestriction: dto.ageRestriction,
          specialInstructions: dto.specialInstructions,
          isFree: dto.isFree ?? false,
          status: EventStatus.DRAFT,
          ...(dto.tickets && {
            tickets: {
              create: dto.tickets.map((t) => ({
                name: t.name as string,
                price: t.price ?? 0,
                isFree: t.isFree ?? false,
                totalCapacity: t.totalCapacity ?? 0,
                maxPerPerson: t.maxPerPerson,
                description: t.description,
                saleStartDate: t.saleStartDate ? new Date(t.saleStartDate) : null,
                saleEndDate: t.saleEndDate ? new Date(t.saleEndDate) : null,
              })),
            },
          }),
          ...(dto.refundPolicy && {
            refundPolicy: {
              create: {
                type: dto.refundPolicy.type!,
                cutoffHours: dto.refundPolicy.cutoffHours,
                refundPercent: dto.refundPolicy.refundPercent,
                refundTo: dto.refundPolicy.refundTo!,
              },
            },
          }),
          ...(dto.media && {
            media: {
              create: dto.media.map((m) => ({
                url: m.key,
                type: m.type,
                order: m.order ?? 0,
              })),
            },
          }),
        },
        include: EVENT_DETAIL_INCLUDE,
      });
    });
    this.auditLogService.log({
      actorId: userId,
      actorRole: 'HOST',
      action: 'EVENT_CREATED',
      entityType: 'EVENT',
      entityId: event.id,
    });
    return event;
  }

  async updateEvent(userId: string, eventId: string, dto: CreateEventDto) {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      include: { hostProfile: { select: { userId: true } } },
    });
    if (!event) throw new NotFoundException('Event not found');
    if (event.kind === EventKind.TICKETED_ONLY || !event.hostProfile || event.hostProfile.userId !== userId)
      throw new ForbiddenException('You do not own this event');
    // DRAFT and UNDER_REVIEW are freely editable (no orders can exist until PUBLISHED). Published
    // events go through the admin-reviewed revision flow instead.
    if (event.status !== EventStatus.DRAFT && event.status !== EventStatus.UNDER_REVIEW)
      throw new ForbiddenException(
        event.status === EventStatus.PUBLISHED
          ? 'Published events are edited via PATCH /events/:id/revision'
          : 'Only draft or under-review events can be edited',
      );

    if (dto.categoryId) {
      const category = await this.prisma.category.findFirst({
        where: { id: dto.categoryId, isActive: true },
        select: { id: true },
      });
      if (!category) throw new NotFoundException('Category not found or inactive');
    }

    const isFree = dto.isFree ?? (event.isFree as boolean);
    if (dto.tickets && isFree && dto.tickets.some((t) => (t.price ?? 0) !== 0))
      throw new BadRequestException('All ticket prices must be 0 for a free event');

    // endDate/eventDate can each be set in this patch or already on the record — validate the
    // effective pair so a partial update can't leave endDate before eventDate.
    const effEventDate =
      dto.eventDate !== undefined ? (dto.eventDate ? new Date(dto.eventDate) : null) : event.eventDate;
    const effEndDate =
      dto.endDate !== undefined ? (dto.endDate ? new Date(dto.endDate) : null) : event.endDate;
    if (effEndDate && effEventDate && effEndDate < effEventDate)
      throw new BadRequestException('endDate cannot be before eventDate');

    return this.prisma.$transaction(async (tx) => {
      // Lock the row and re-check status inside the transaction. This serialises against a
      // concurrent admin approve/reject (both compare-and-set on status), so an edit can never
      // land on an event that just became PUBLISHED, and no update is lost.
      const locked = await tx.$queryRaw<Array<{ status: EventStatus }>>`
        SELECT status FROM events WHERE id = ${eventId} FOR UPDATE
      `;
      const currentStatus = locked[0]?.status;
      if (!currentStatus) throw new NotFoundException('Event not found');
      if (currentStatus !== EventStatus.DRAFT && currentStatus !== EventStatus.UNDER_REVIEW)
        throw new ForbiddenException('Event can no longer be edited (it may have just been approved)');

      await applyEventChanges(tx, eventId, dto as EventChanges);

      // Editing an event that was under review recalls it to DRAFT and clears its submission — the
      // host must re-submit, so admins only ever review the exact version that was last submitted.
      if (currentStatus === EventStatus.UNDER_REVIEW) {
        await tx.event.update({
          where: { id: eventId },
          data: { status: EventStatus.DRAFT, submittedAt: null },
        });
      }

      return tx.event.findUnique({
        where: { id: eventId },
        include: EVENT_DETAIL_INCLUDE,
      });
    });
  }

  /**
   * Records or updates a host's proposed edits to an already-PUBLISHED event. The live event stays
   * untouched and publicly visible; the changes wait in a single PENDING {@link EventChanges}
   * revision until an admin approves or rejects them. Re-submitting replaces the pending revision
   * (at most one per event). Only the whitelisted content + venue fields can appear here — the DTO
   * plus the global `forbidNonWhitelisted` pipe reject any locked field before this runs.
   */
  async upsertRevision(userId: string, eventId: string, dto: UpdatePublishedEventDto) {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      include: { hostProfile: { select: { userId: true } } },
    });
    if (!event) throw new NotFoundException('Event not found');
    if (event.kind === EventKind.TICKETED_ONLY || !event.hostProfile || event.hostProfile.userId !== userId)
      throw new ForbiddenException('You do not own this event');
    if (event.status !== EventStatus.PUBLISHED)
      throw new ForbiddenException(
        'Only published events accept revisions. Drafts are edited directly via PATCH /events/:id.',
      );

    if (dto.categoryId) {
      const category = await this.prisma.category.findFirst({
        where: { id: dto.categoryId, isActive: true },
        select: { id: true },
      });
      if (!category) throw new NotFoundException('Category not found or inactive');
    }

    // Drop undefined keys so the stored snapshot is a clean diff of only what the host changed.
    const changes = JSON.parse(JSON.stringify(dto)) as EventChanges;
    if (Object.keys(changes).length === 0)
      throw new BadRequestException('No changes provided');
    const changesJson = changes as unknown as Prisma.InputJsonValue;

    const touchesVenue =
      dto.venueName !== undefined ||
      dto.fullAddress !== undefined ||
      dto.city !== undefined ||
      dto.latitude !== undefined ||
      dto.longitude !== undefined;

    const existing = await this.prisma.eventRevision.findFirst({
      where: { eventId, status: 'PENDING' },
      select: { id: true },
    });

    const revision = existing
      ? await this.prisma.eventRevision.update({
          where: { id: existing.id },
          data: { changes: changesJson, touchesVenue, submittedBy: userId },
        })
      : await this.prisma.eventRevision.create({
          data: {
            eventId,
            changes: changesJson,
            touchesVenue,
            submittedBy: userId,
            status: 'PENDING',
          },
        });

    this.auditLogService.log({
      actorId: userId,
      actorRole: 'HOST',
      action: 'EVENT_REVISION_SUBMITTED',
      entityType: 'EVENT',
      entityId: eventId,
      metadata: { revisionId: revision.id, touchesVenue },
    });

    // Notify admins there is a revision to review. Venue-touching edits are flagged so the queue
    // (and the alert) can be prioritised — a last-minute venue change should be picked up fast.
    const adminRoles = ['SUPER_ADMIN', 'CITY_ADMIN', 'MODERATOR'];
    const admins = await this.prisma.user.findMany({
      where: { isActive: true, role: { name: { in: adminRoles } } },
      select: { id: true },
    });
    const title = event.title ?? 'Untitled';
    const notifyResults = await Promise.allSettled(
      admins.map((admin) =>
        this.notificationsService.create(
          admin.id,
          touchesVenue ? 'event_revision_pending_venue' : 'event_revision_pending',
          touchesVenue ? 'Venue change pending review' : 'Event edit pending review',
          `Host edits to "${title}" are awaiting review${touchesVenue ? ' (venue change — please prioritise)' : ''}.`,
          { eventId, revisionId: revision.id, touchesVenue },
        ),
      ),
    );
    notifyResults.forEach((r, i) => {
      if (r.status === 'rejected')
        this.logger.error(`Failed to notify admin ${admins[i].id} of pending revision`, r.reason);
    });

    return revision;
  }

  async submitEvent(userId: string, eventId: string) {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      include: {
        hostProfile: { select: { userId: true, approvalStatus: true } },
        tickets: { select: { id: true } },
        refundPolicy: { select: { id: true } },
      },
    });
    if (!event) throw new NotFoundException('Event not found');
    if (event.kind === EventKind.TICKETED_ONLY || !event.hostProfile || event.hostProfile.userId !== userId)
      throw new ForbiddenException('You do not own this event');
    if (event.hostProfile.approvalStatus === 'SUSPENDED')
      throw new ForbiddenException('Your account is suspended. Please contact support.');
    if (event.status !== EventStatus.DRAFT)
      throw new ForbiddenException('Only DRAFT events can be submitted for review');

    const missing: string[] = [];
    if (!event.title) missing.push('title');
    if (!event.description) missing.push('description');
    if (!event.eventType) missing.push('eventType');
    if (!event.categoryId) missing.push('categoryId');
    if (!event.languages?.length) missing.push('languages');
    if (!event.eventDate) missing.push('eventDate');
    if (!event.startTime) missing.push('startTime');
    if (!event.endTime) missing.push('endTime');
    if (!event.venueName) missing.push('venueName');
    if (!event.fullAddress) missing.push('fullAddress');
    if (!(event.whatToExpect as string[])?.length) missing.push('whatToExpect');
    if (!(event.whoShouldAttend as string[])?.length) missing.push('whoShouldAttend');
    if (!event.tickets.length) missing.push('tickets');
    if (!event.refundPolicy) missing.push('refundPolicy');
    if (event.eventDate && event.eventDate <= new Date()) missing.push('eventDate (must be in the future)');

    if (missing.length)
      throw new BadRequestException(`Event is incomplete. Missing: ${missing.join(', ')}`);

    const updated = await this.prisma.event.update({
      where: { id: eventId },
      data: { status: EventStatus.UNDER_REVIEW, submittedAt: new Date() },
      include: EVENT_DETAIL_INCLUDE,
    });

    const adminRoles = ['SUPER_ADMIN', 'CITY_ADMIN', 'MODERATOR'];
    const admins = await this.prisma.user.findMany({
      where: { isActive: true, role: { name: { in: adminRoles } } },
      select: { id: true },
    });

    this.auditLogService.log({
      actorId: userId,
      actorRole: 'HOST',
      action: 'EVENT_SUBMITTED_FOR_REVIEW',
      entityType: 'EVENT',
      entityId: eventId,
    });

    const notifyResults = await Promise.allSettled(
      admins.map((admin) =>
        this.notificationsService.create(
          admin.id,
          'event_pending_review',
          'New Event Pending Review',
          `A new event "${event.title ?? 'Untitled'}" has been submitted for review.`,
        ),
      ),
    );
    notifyResults.forEach((r, i) => {
      if (r.status === 'rejected')
        this.logger.error(`Failed to notify admin ${admins[i].id} of pending event`, r.reason);
    });

    return updated;
  }

  async getMyEvents(userId: string, query: ListMyEventsQueryDto) {
    const hostProfile = await this.prisma.hostProfile.findUnique({
      where: { userId },
      select: { id: true },
    });
    if (!hostProfile) throw new NotFoundException('Host profile not found');

    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const where: any = {
      hostProfileId: hostProfile.id,
      ...(query.status && { status: query.status }),
    };

    const [events, total] = await Promise.all([
      this.prisma.event.findMany({
        where,
        select: {
          id: true,
          title: true,
          status: true,
          eventDate: true,
          endDate: true,
          startTime: true,
          endTime: true,
          city: true,
          venueName: true,
          isFree: true,
          adminRejectionRemark: true,
          submittedAt: true,
          createdAt: true,
          category: { select: { id: true, name: true } },
          media: {
            where: { type: 'COVER' },
            select: { url: true },
            take: 1,
          },
          tickets: {
            select: { totalCapacity: true, price: true },
          },
        },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.event.count({ where }),
    ]);

    const enriched = await Promise.all(
      events.map(async (e) => {
        const cover = e.media[0];
        const totalCapacity = e.tickets.reduce((sum, t) => sum + t.totalCapacity, 0);
        const prices = e.tickets.map((t) => Number(t.price)).filter((p) => p > 0);
        const startingPrice = prices.length ? Math.min(...prices) : null;

        const { media: _media, tickets: _tickets, ...rest } = e;
        return {
          ...rest,
          // Raw `status` is preserved (drives the tab filter); `displayStatus` adds the real-time
          // LIVE window and the pre-sweep COMPLETED that the persisted column may not show yet.
          displayStatus: deriveEventStatus(e),
          coverImageUrl: cover
            ? await this.storageService.getPresignedDownloadUrl(cover.url)
            : null,
          totalCapacity,
          startingPrice,
        };
      }),
    );

    return { events: enriched, total, page, limit };
  }

  async getMyEventById(userId: string, eventId: string) {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      include: {
        ...EVENT_DETAIL_INCLUDE,
        hostProfile: { select: { id: true, displayName: true, userId: true } },
        media: { orderBy: { order: 'asc' } },
        revisions: { where: { status: 'PENDING' }, orderBy: { createdAt: 'desc' }, take: 1 },
        communities: {
          select: {
            source: true,
            community: {
              select: {
                id: true,
                slug: true,
                name: true,
                description: true,
                type: true,
                access: true,
                primaryCity: true,
                memberCount: true,
                coverImageKey: true,
                iconKey: true,
                events: {
                  where: {
                    event: {
                      eventDate: { gte: new Date() },
                      status: EventStatus.PUBLISHED,
                    },
                  },
                  select: { id: true },
                },
              },
            },
          },
        },
      },
    });
    if (!event) throw new NotFoundException('Event not found');
    if (event.kind === EventKind.TICKETED_ONLY || !event.hostProfile || event.hostProfile.userId !== userId)
      throw new ForbiddenException('You do not own this event');
    const { revisions = [], ...eventRest } = event;
    const withMedia = await this.withSignedMedia(eventRest);
    const communities = await Promise.all(
      event.communities.map(async ({ source, community }) => ({
        id: community.id,
        slug: community.slug,
        name: community.name,
        description: community.description,
        type: community.type,
        access: community.access,
        city: community.primaryCity,
        memberCount: community.memberCount,
        upcomingExperiencesCount: community.events.length,
        source,
        coverImageUrl: community.coverImageKey
          ? await this.storageService.getPresignedDownloadUrl(community.coverImageKey)
          : null,
        iconUrl: community.iconKey
          ? await this.storageService.getPresignedDownloadUrl(community.iconKey)
          : null,
      })),
    );

    // Surface the host's own pending edits (with signed media previews) so the app can render a
    // "changes under review" banner alongside the still-live event.
    const pending = revisions[0] ?? null;
    let pendingRevision: Record<string, unknown> | null = null;
    if (pending) {
      const changes = pending.changes as unknown as EventChanges;
      const mediaPreview = changes.media
        ? await Promise.all(
            changes.media.map(async (m) => ({
              ...m,
              url: await this.storageService.getPresignedDownloadUrl(m.key),
            })),
          )
        : undefined;
      pendingRevision = {
        ...pending,
        changes: mediaPreview ? { ...changes, media: mediaPreview } : changes,
      };
    }

    return { ...withMedia, displayStatus: deriveEventStatus(withMedia), communities, pendingRevision };
  }

  async getEventAttendees(hostUserId: string, eventId: string, page = 1, limit = 50) {
    const hostProfile = await this.prisma.hostProfile.findUnique({
      where: { userId: hostUserId },
      select: { id: true },
    });
    if (!hostProfile) throw new NotFoundException('Host profile not found');

    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: { hostProfileId: true },
    });
    if (!event) throw new NotFoundException('Event not found');
    if (event.hostProfileId !== hostProfile.id) throw new ForbiddenException('You do not own this event');

    const [attendees, total] = await Promise.all([
      this.prisma.orderAttendee.findMany({
        where: { orderItem: { order: { eventId, status: 'CONFIRMED' } } },
        select: {
          fullName: true,
          checkedInAt: true,
          orderItem: {
            select: {
              unitPrice: true,
              ticket: { select: { name: true } },
              order: { select: { confirmedAt: true, bookingId: true } },
            },
          },
        },
        orderBy: { orderItem: { order: { confirmedAt: 'desc' } } },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.orderAttendee.count({
        where: { orderItem: { order: { eventId, status: 'CONFIRMED' } } },
      }),
    ]);

    const rows = attendees.map((a) => {
      const spaceIdx = a.fullName.indexOf(' ');
      return {
        firstName:   spaceIdx === -1 ? a.fullName : a.fullName.slice(0, spaceIdx),
        lastName:    spaceIdx === -1 ? ''         : a.fullName.slice(spaceIdx + 1),
        ticketType:  a.orderItem.ticket.name,
        bookingDate: a.orderItem.order.confirmedAt,
        bookingId:   a.orderItem.order.bookingId,
        amountPaid:  a.orderItem.unitPrice,
        isCheckedIn: !!a.checkedInAt,
        checkedInAt: a.checkedInAt ?? null,
      };
    });

    return { attendees: rows, total, page, limit };
  }

  async cancelEvent(userId: string, eventId: string, dto: CancelEventDto) {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      include: { hostProfile: { select: { userId: true } } },
    });
    if (!event) throw new NotFoundException('Event not found');
    if (event.kind === EventKind.TICKETED_ONLY || !event.hostProfile || event.hostProfile.userId !== userId)
      throw new ForbiddenException('You do not own this event');
    if (event.status !== EventStatus.PUBLISHED)
      throw new BadRequestException('Only PUBLISHED events can be cancelled');
    // Belt-and-suspenders for the ≤30-min window before the completion cron flips an ended event:
    // a past event is over, not cancellable.
    if (hasEventEnded(event))
      throw new BadRequestException('Cannot cancel an event that has already ended');

    const pendingOrders = await this.prisma.order.findMany({
      where: { eventId, status: 'PENDING_PAYMENT' },
      select: {
        id: true,
        couponId: true,
        items: { select: { ticketId: true, quantity: true } },
      },
    });

    const cancelled = await this.prisma.$transaction(async (tx) => {
      const result = await tx.event.update({
        where: { id: eventId },
        data: {
          status: EventStatus.CANCELLED,
          cancelledAt: new Date(),
          cancellationReason: dto.cancellationReason,
        },
        include: EVENT_DETAIL_INCLUDE,
      });

      for (const order of pendingOrders) {
        for (const item of order.items) {
          await tx.$executeRaw`
            UPDATE event_tickets
            SET sold_count = GREATEST(sold_count - ${item.quantity}, 0)
            WHERE id = ${item.ticketId}
          `;
        }
        if (order.couponId) {
          await tx.$executeRaw`
            UPDATE coupons
            SET usage_count = GREATEST(usage_count - 1, 0)
            WHERE id = ${order.couponId}
          `;
        }
      }

      if (pendingOrders.length > 0) {
        await tx.order.updateMany({
          where: { id: { in: pendingOrders.map((o) => o.id) } },
          data: { status: 'CANCELLED', cancelledAt: new Date(), cancellationReason: 'EVENT_CANCELLED' },
        });
      }

      return result;
    });

    if (event.hostProfileId) {
      await this.syncTotalEventsHosted(event.hostProfileId);
    }

    this.auditLogService.log({
      actorId: userId,
      actorRole: 'HOST',
      action: 'EVENT_CANCELLED',
      entityType: 'EVENT',
      entityId: eventId,
      metadata: { reason: dto.cancellationReason, pendingOrdersCancelled: pendingOrders.length },
    });

    // Fan out refunds for all paid, confirmed orders
    void this.fanOutEventCancellationRefunds(eventId, userId);

    return cancelled;
  }

  private async syncTotalEventsHosted(hostProfileId: string): Promise<void> {
    const count = await this.prisma.event.count({
      // Count both so the tally stays stable when the completion cron flips PUBLISHED → COMPLETED.
      where: { hostProfileId, status: { in: APPROVED_EVENT_STATUSES } },
    });
    await this.prisma.hostProfile.update({
      where: { id: hostProfileId },
      data: { totalEventsHosted: count },
    });
  }

  private async fanOutEventCancellationRefunds(eventId: string, actorId: string) {
    const confirmedOrders = await this.prisma.order.findMany({
      where: { eventId, status: { in: ['CONFIRMED', 'PARTIALLY_REFUNDED'] } },
      include: {
        items: {
          include: { attendees: { where: { cancelledAt: null }, select: { id: true } } },
        },
      },
    });

    for (const order of confirmedOrders) {
      const items = order.items
        .map((item) => ({
          orderItemId: item.id,
          quantity: item.quantity - item.cancelledCount,
          attendeeIds: item.attendees.map((a) => a.id),
        }))
        .filter((i) => i.quantity > 0 && i.attendeeIds.length > 0);

      if (items.length === 0) continue;

      await this.refundsService
        .initiateCancellation(order.id, items, 'EVENT_CANCELLED', actorId)
        .catch((err) => this.logger.error(`Failed to initiate refund for order ${order.id}`, err));
    }

    if (confirmedOrders.length > 0)
      this.logger.log(`Initiated refunds for ${confirmedOrders.length} confirmed order(s) on event ${eventId}`);
  }

  async browseEvents(query: BrowseEventsQueryDto, firebaseUid?: string | null) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const sortOrder = query.sortOrder ?? 'asc';

    // Resolve interest slugs → category IDs via InterestCategory mapping
    let resolvedCategoryIds: string[] | undefined;
    if (query.interestSlugs?.length) {
      const interests = await this.prisma.interest.findMany({
        where: { slug: { in: query.interestSlugs } },
        include: { categoryMappings: { select: { categoryId: true } } },
      });
      resolvedCategoryIds = [...new Set(interests.flatMap((i) => i.categoryMappings.map((m) => m.categoryId)))];
    }

    // Union direct categoryId with interest-resolved category IDs
    const allCategoryIds = [
      ...(query.categoryId ? [query.categoryId] : []),
      ...(resolvedCategoryIds ?? []),
    ];
    const categoryFilter = allCategoryIds.length
      ? { categoryId: { in: [...new Set(allCategoryIds)] } }
      : {};

    // Default to upcoming events; respect explicit dateFrom if provided
    const dateFilter = {
      eventDate: {
        gte: query.dateFrom ? new Date(query.dateFrom) : new Date(),
        ...(query.dateTo && { lte: new Date(query.dateTo) }),
      },
    };

    const where: Prisma.EventWhereInput = {
      kind: EventKind.HOST_EVENT,
      status: EventStatus.PUBLISHED,
      visibility: Visibility.PUBLIC,
      ...categoryFilter,
      ...dateFilter,
      ...(query.city && { city: { contains: query.city, mode: Prisma.QueryMode.insensitive } }),
      ...(query.isFree !== undefined && { isFree: query.isFree }),
      ...(query.search && { title: { contains: query.search, mode: Prisma.QueryMode.insensitive } }),
    };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const orderBy: any =
      query.sortBy === 'price'
        ? { tickets: { _min: { price: sortOrder } } }
        : { eventDate: sortOrder };

    const [events, total] = await Promise.all([
      this.prisma.event.findMany({
        where,
        select: {
          id: true,
          title: true,
          eventType: true,
          eventDate: true,
          endDate: true,
          startTime: true,
          venueName: true,
          tags: true,
          category: { select: { id: true, name: true } },
          media: { where: { type: 'COVER' }, select: { url: true }, take: 1 },
          tickets: { select: { price: true } },
        },
        orderBy,
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.event.count({ where }),
    ]);

    let savedSet = new Set<string>();
    if (firebaseUid) {
      const user = await this.prisma.user.findUnique({ where: { firebaseUid }, select: { id: true } });
      if (user && events.length) {
        const rows = await this.prisma.savedEvent.findMany({
          where: { userId: user.id, eventId: { in: events.map((e) => e.id) } },
          select: { eventId: true },
        });
        savedSet = new Set(rows.map((r) => r.eventId));
      }
    }

    const enriched = await Promise.all(
      events.map(async (e) => {
        const cover = e.media[0];
        const prices = e.tickets.map((t) => Number(t.price)).filter((p) => p > 0);
        const startingPrice = prices.length ? Math.min(...prices) : null;
        const { media: _media, tickets: _tickets, ...rest } = e;
        return {
          ...rest,
          coverImageUrl: cover ? await this.storageService.getPresignedDownloadUrl(cover.url) : null,
          startingPrice,
          isSaved: savedSet.has(e.id),
        };
      }),
    );

    return { events: enriched, total, page, limit };
  }

  async getPublicEventById(eventId: string, firebaseUid?: string | null) {
    const event = await this.prisma.event.findUnique({
      // COMPLETED included so an attendee can still view (and review) a past event they attended.
      where: {
        id: eventId,
        kind: EventKind.HOST_EVENT,
        status: { in: APPROVED_EVENT_STATUSES },
        visibility: Visibility.PUBLIC,
      },
      select: {
        id: true,
        title: true,
        status: true,
        description: true,
        eventType: true,
        languages: true,
        tags: true,
        eventDate: true,
        endDate: true,
        startTime: true,
        endTime: true,
        venueName: true,
        fullAddress: true,
        city: true,
        latitude: true,
        longitude: true,
        whatToExpect: true,
        whoShouldAttend: true,
        vibeSummary: true,
        crowdPulse: true,
        isFree: true,
        ageRestriction: true,
        specialInstructions: true,
        category: { select: { id: true, name: true } },
        hostProfile: {
          select: {
            id: true,
            displayName: true,
            tagline: true,
            averageRating: true,
            totalReviews: true,
            totalEventsHosted: true,
          },
        },
        tickets: {
          select: {
            id: true,
            name: true,
            price: true,
            totalCapacity: true,
            maxPerPerson: true,
            description: true,
            saleStartDate: true,
            saleEndDate: true,
          },
        },
        refundPolicy: true,
        media: { orderBy: { order: 'asc' } },
        communities: {
          select: {
            community: {
              select: {
                id: true,
                slug: true,
                name: true,
                description: true,
                type: true,
                access: true,
                primaryCity: true,
                memberCount: true,
                coverImageKey: true,
                iconKey: true,
                events: {
                  where: {
                    event: {
                      eventDate: { gte: new Date() },
                      status: EventStatus.PUBLISHED,
                    },
                  },
                  select: { id: true },
                },
              },
            },
          },
        },
      },
    });

    if (!event) throw new NotFoundException('Event not found');

    const [signedMedia, reviewAgg, recentReviews, communities] = await Promise.all([
      Promise.all(
        event.media.map(async (m) => ({
          ...m,
          url: await this.storageService.getPresignedDownloadUrl(m.url),
        })),
      ),
      this.prisma.eventReview.aggregate({
        where: { eventId, isVisible: true },
        _avg: { rating: true },
        _count: { rating: true },
      }),
      this.prisma.eventReview.findMany({
        where: { eventId, isVisible: true },
        select: {
          id: true,
          rating: true,
          highlights: true,
          body: true,
          createdAt: true,
          user: { select: { id: true, firstName: true, lastName: true, avatarUrl: true } },
          photos: {
            where: { approvalStatus: 'APPROVED' },
            select: { id: true, key: true },
          },
        },
        orderBy: { createdAt: 'desc' },
        take: 3,
      }),
      Promise.all(
        event.communities.map(async ({ community }) => ({
          id: community.id,
          slug: community.slug,
          name: community.name,
          description: community.description,
          type: community.type,
          access: community.access,
          city: community.primaryCity,
          memberCount: community.memberCount,
          upcomingExperiencesCount: community.events.length,
          coverImageUrl: community.coverImageKey
            ? await this.storageService.getPresignedDownloadUrl(community.coverImageKey)
            : null,
          iconUrl: community.iconKey
            ? await this.storageService.getPresignedDownloadUrl(community.iconKey)
            : null,
        })),
      ),
    ]);

    const signedReviews = await Promise.all(
      recentReviews.map(async (r) => ({
        ...r,
        photos: await Promise.all(
          r.photos.map(async (p) => ({
            id: p.id,
            url: await this.storageService.getPresignedDownloadUrl(p.key),
          })),
        ),
      })),
    );

    const prices = event.tickets.map((t) => Number(t.price)).filter((p) => p > 0);
    const startingPrice = prices.length ? Math.min(...prices) : null;

    const reviewSummary = {
      averageRating: reviewAgg._avg.rating ? Math.round(reviewAgg._avg.rating * 10) / 10 : null,
      reviewCount: reviewAgg._count.rating,
      recentReviews: signedReviews,
    };

    let isSaved = false;
    if (firebaseUid) {
      const user = await this.prisma.user.findUnique({ where: { firebaseUid }, select: { id: true } });
      if (user) {
        const saved = await this.prisma.savedEvent.findUnique({
          where: { userId_eventId: { userId: user.id, eventId } },
          select: { id: true },
        });
        isSaved = !!saved;
      }
    }

    return {
      ...event,
      displayStatus: deriveEventStatus(event),
      media: signedMedia,
      startingPrice,
      reviewSummary,
      isSaved,
      communities,
    };
  }

  // ─── Save / unsave ─────────────────────────────────────────────────────────

  async saveEvent(eventId: string, firebaseUid: string) {
    const [user, event] = await Promise.all([
      this.prisma.user.findUnique({ where: { firebaseUid }, select: { id: true } }),
      this.prisma.event.findUnique({
        where: { id: eventId, kind: EventKind.HOST_EVENT, status: EventStatus.PUBLISHED },
        select: { id: true },
      }),
    ]);
    if (!user) throw new NotFoundException('User not found');
    if (!event) throw new NotFoundException('Event not found');

    await this.prisma.savedEvent.upsert({
      where: { userId_eventId: { userId: user.id, eventId } },
      create: { userId: user.id, eventId },
      update: {},
    });
    return { saved: true };
  }

  async unsaveEvent(eventId: string, firebaseUid: string) {
    const user = await this.prisma.user.findUnique({ where: { firebaseUid }, select: { id: true } });
    if (!user) throw new NotFoundException('User not found');

    await this.prisma.savedEvent.deleteMany({ where: { userId: user.id, eventId } });
    return { saved: false };
  }

  async listSavedEvents(firebaseUid: string, query: ListSavedEventsQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    const user = await this.prisma.user.findUnique({ where: { firebaseUid }, select: { id: true } });
    if (!user) throw new NotFoundException('User not found');

    const where = { userId: user.id, event: { kind: EventKind.HOST_EVENT } };
    const [rows, total] = await Promise.all([
      this.prisma.savedEvent.findMany({
        where,
        include: {
          event: {
            select: {
              id: true,
              title: true,
              eventType: true,
              eventDate: true,
              startTime: true,
              venueName: true,
              city: true,
              isFree: true,
              tags: true,
              status: true,
              category: { select: { id: true, name: true } },
              media: { where: { type: 'COVER' }, select: { url: true }, take: 1 },
              tickets: { select: { price: true } },
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.savedEvent.count({ where }),
    ]);

    const data = await Promise.all(
      rows.map(async ({ event, createdAt }) => {
        const cover = event.media[0];
        const prices = event.tickets.map((t) => Number(t.price)).filter((p) => p > 0);
        const { media: _media, tickets: _tickets, ...rest } = event;
        return {
          ...rest,
          coverImageUrl: cover ? await this.storageService.getPresignedDownloadUrl(cover.url) : null,
          startingPrice: prices.length ? Math.min(...prices) : null,
          isSaved: true,
          savedAt: createdAt,
        };
      }),
    );

    return { data, total, page, limit };
  }

  async deleteEvent(userId: string, eventId: string): Promise<void> {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      include: { hostProfile: { select: { userId: true } } },
    });
    if (!event) throw new NotFoundException('Event not found');
    if (event.kind === EventKind.TICKETED_ONLY || !event.hostProfile || event.hostProfile.userId !== userId)
      throw new ForbiddenException('You do not own this event');
    if (event.status !== EventStatus.DRAFT)
      throw new BadRequestException('Only DRAFT events can be deleted');

    await this.prisma.event.delete({ where: { id: eventId } });
  }

  async getEventPricingConfig(eventId: string) {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: {
        kind: true,
        platformFeeWaived: true,
        hostProfile: {
          select: {
            id: true,
            subscriptions: {
              where: { status: 'ACTIVE' },
              select: { lockedFeeRate: true },
              take: 1,
            },
          },
        },
      },
    });
    if (!event || event.kind === EventKind.TICKETED_ONLY || !event.hostProfile)
      throw new NotFoundException('Event not found');

    let feeRate = 0;
    if (!event.platformFeeWaived) {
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

    const promo = event.platformFeeWaived
      ? null
      : await this.peekActiveHostFeePromo(event.hostProfile.id, eventId);

    let effectiveFeeRate = feeRate;
    if (promo) {
      if (promo.discountType === 'PERCENTAGE') {
        effectiveFeeRate = Math.round(feeRate * (1 - promo.discountValue / 100) * 10000) / 10000;
      } else {
        effectiveFeeRate = Math.round(Math.max(0, feeRate - promo.discountValue / 100) * 10000) / 10000;
      }
    }

    const cachedGst = await this.redisService.get<number>('platform_config:gst_rate');
    let gstRate: number;
    if (cachedGst !== null) {
      gstRate = cachedGst;
    } else {
      const config = await this.prisma.platformConfig.findUnique({ where: { key: 'gst_rate' } });
      gstRate = config ? parseFloat(config.value) : 0.18;
      await this.redisService.set('platform_config:gst_rate', gstRate, 300);
    }

    return {
      platformFeeRate: effectiveFeeRate,
      gstRate,
      platformFeeWaived: event.platformFeeWaived,
      hostFeePromoApplied: !!promo,
    };
  }

  async getAvailableOffers(eventId: string, userId: string) {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId, kind: EventKind.HOST_EVENT, status: EventStatus.PUBLISHED },
      select: { id: true },
    });
    if (!event) throw new NotFoundException('Event not found');

    const now = new Date();
    const cacheKey = `event_offers:${eventId}`;

    let candidates = await this.redisService.get<any[]>(cacheKey);
    if (!candidates) {
      const rows = await this.prisma.coupon.findMany({
        where: {
          eventId,
          target: 'ATTENDEE',
          isActive: true,
          AND: [
            { OR: [{ validFrom: null }, { validFrom: { lte: now } }] },
            { OR: [{ validUntil: null }, { validUntil: { gte: now } }] },
          ],
        },
        select: {
          id: true,
          code: true,
          description: true,
          discountType: true,
          discountValue: true,
          maxDiscountAmount: true,
          minOrderValue: true,
          validUntil: true,
          maxUsages: true,
          usageCount: true,
          maxUsagesPerUser: true,
        },
      });

      // Drop globally exhausted codes before caching
      candidates = rows.filter((c) => c.maxUsages === null || c.usageCount < c.maxUsages);
      await this.redisService.set(cacheKey, candidates, 60);
    }

    // Per-user filter: exclude codes this user has personally exhausted
    const usable = await Promise.all(
      candidates.map(async (c) => {
        if (!c.maxUsagesPerUser) return c;
        const used = await this.prisma.order.count({
          where: { userId, couponId: c.id, status: { in: ['CONFIRMED', 'PENDING_PAYMENT'] } },
        });
        return used < c.maxUsagesPerUser ? c : null;
      }),
    );

    // Return only the fields the frontend needs — no internal counters
    return usable
      .filter(Boolean)
      .map(({ id: _id, maxUsages: _mu, usageCount: _uc, maxUsagesPerUser: _mup, ...safe }) => safe);
  }

  private async peekActiveHostFeePromo(hostProfileId: string, eventId: string) {
    const now = new Date();

    const existingUsage = await this.prisma.hostFeePromoUsage.findFirst({
      where: { eventId },
      select: { promo: { select: { id: true, discountType: true, discountValue: true } } },
    });
    if (existingUsage) return existingUsage.promo;

    const promo = await this.prisma.hostFeePromo.findFirst({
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
    return promo;
  }

  async getTicketedEventBySlug(slug: string) {
    const event = await this.prisma.event.findFirst({
      where: {
        slug,
        kind: EventKind.TICKETED_ONLY,
        status: EventStatus.PUBLISHED,
      },
      select: {
        id: true,
        slug: true,
        title: true,
        description: true,
        eventDate: true,
        endDate: true,
        startTime: true,
        endTime: true,
        venueName: true,
        fullAddress: true,
        city: true,
        latitude: true,
        longitude: true,
        status: true,
        media: {
          where: { type: MediaType.COVER },
          orderBy: { order: 'asc' },
          take: 1,
          select: { url: true },
        },
      },
    });
    if (!event) throw new NotFoundException('Event not found');
    if (hasEventEnded(event)) {
      throw new NotFoundException('Event has ended');
    }
    const coverKey = event.media?.[0]?.url ?? null;
    const posterUrl = coverKey
      ? await this.storageService.getPresignedDownloadUrl(coverKey).catch(() => null)
      : null;
    const { media: _media, ...rest } = event;
    return { ...rest, posterUrl };
  }

  private getTicketingSecret(): string {
    return (
      this.configService?.get<string>('ticketing.accessTokenSecret') ??
      'meetday-test-ticketing-secret-fallback-32chars'
    );
  }

  private getMaxQuantityPerOrder(): number {
    return this.configService?.get<number>('ticketing.maxQuantityPerOrder') ?? 10;
  }

  private getTokenTtlSeconds(): number {
    return this.configService?.get<number>('ticketing.accessTokenTtlSeconds') ?? 7200;
  }

  private hashCommunityCode(code: string): string {
    return crypto.createHash('sha256').update(code).digest('base64url');
  }

  private assertActiveEligibilityAndCode(
    eligibility: {
      id: string;
      eventId: string;
      isActive: boolean;
      communityCode?: string | null;
    } | null,
    expectedEventId: string,
    tokenCodeHash: string,
  ) {
    if (
      !eligibility ||
      eligibility.eventId !== expectedEventId ||
      !eligibility.isActive ||
      !eligibility.communityCode
    ) {
      throw new ForbiddenException('Community access is no longer active');
    }
    const expectedHash = this.hashCommunityCode(eligibility.communityCode);
    const providedBuf = Buffer.from(tokenCodeHash);
    const expectedBuf = Buffer.from(expectedHash);
    if (
      providedBuf.length !== expectedBuf.length ||
      !crypto.timingSafeEqual(providedBuf, expectedBuf)
    ) {
      throw new ForbiddenException(
        'Sorry, the community code has been changed. Please enter the new code.',
      );
    }
  }

  private signCommunityAccessToken(payload: {
    eventId: string;
    eligibilityId: string;
    codeHash: string;
    iat: number;
    exp: number;
  }): string {
    const headerB64 = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const payloadB64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const signingInput = `${headerB64}.${payloadB64}`;
    const signatureB64 = crypto
      .createHmac('sha256', this.getTicketingSecret())
      .update(signingInput)
      .digest('base64url');
    return `${signingInput}.${signatureB64}`;
  }

  private verifyCommunityAccessToken(token?: string): {
    eventId: string;
    eligibilityId: string;
    codeHash: string;
    exp: number;
  } {
    if (!token || typeof token !== 'string') {
      throw new UnauthorizedException('Community access token required');
    }
    const parts = token.trim().split('.');
    if (parts.length !== 3) {
      throw new UnauthorizedException('Invalid community access token');
    }
    const [headerB64, payloadB64, sigB64] = parts;
    const expectedSig = crypto
      .createHmac('sha256', this.getTicketingSecret())
      .update(`${headerB64}.${payloadB64}`)
      .digest('base64url');

    const providedBuf = Buffer.from(sigB64);
    const expectedBuf = Buffer.from(expectedSig);
    if (
      providedBuf.length !== expectedBuf.length ||
      !crypto.timingSafeEqual(providedBuf, expectedBuf)
    ) {
      throw new UnauthorizedException('Invalid community access token');
    }

    let parsed: {
      eventId?: unknown;
      eligibilityId?: unknown;
      codeHash?: unknown;
      exp?: unknown;
    };
    try {
      parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    } catch {
      throw new UnauthorizedException('Invalid community access token');
    }

    if (
      typeof parsed.eventId !== 'string' ||
      typeof parsed.eligibilityId !== 'string' ||
      typeof parsed.codeHash !== 'string' ||
      typeof parsed.exp !== 'number'
    ) {
      throw new UnauthorizedException('Invalid community access token');
    }

    if (parsed.exp <= Math.floor(Date.now() / 1000)) {
      throw new UnauthorizedException('Community access token expired');
    }

    return {
      eventId: parsed.eventId,
      eligibilityId: parsed.eligibilityId,
      codeHash: parsed.codeHash,
      exp: parsed.exp,
    };
  }

  private async withRedisFailClosed<T>(op: () => Promise<T>): Promise<T> {
    const TIMEOUT_MS = 2000;
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        op(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Redis timeout')), TIMEOUT_MS);
        }),
      ]);
    } catch (err) {
      if (err instanceof HttpException) throw err;
      this.logger.error('Community code rate-limiter unavailable (failing closed)');
      throw new ServiceUnavailableException(
        'Verification temporarily unavailable. Please try again shortly.',
      );
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async checkVerifyCodeRateLimit(clientIp: string, slug: string): Promise<void> {
    const MAX_FAILED_ATTEMPTS = 20; // per IP + slug per 10 min (allows shared college Wi-Fi typos without failing)
    const MAX_TOTAL_ATTEMPTS = 100; // generous total cap per IP + slug per 10 min across valid codes
    const WINDOW_SECONDS = 600;
    const LOCKOUT_SECONDS = 1800;

    const ipKey = clientIp || 'unknown';
    const lockKey = `ticket_code_lock:${ipKey}:${slug}`;
    const failKey = `ticket_code_rl:${ipKey}:${slug}`;
    const totalKey = `ticket_code_total:${ipKey}:${slug}`;

    await this.withRedisFailClosed(async () => {
      if (await this.redisService.exists(lockKey)) {
        const lockTtl = await this.redisService.ttl(lockKey);
        const retryAfterSeconds = lockTtl > 0 ? lockTtl : LOCKOUT_SECONDS;
        throw new HttpException(
          {
            statusCode: HttpStatus.TOO_MANY_REQUESTS,
            message: `Too many attempts. Please wait ${retryAfterSeconds} seconds and try again.`,
            retryAfterSeconds,
          },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }

      const failCount = (await this.redisService.get<number>(failKey)) ?? 0;
      if (failCount >= MAX_FAILED_ATTEMPTS) {
        const remainingTtl = await this.redisService.ttl(failKey);
        const retryAfterSeconds = remainingTtl > 0 ? remainingTtl : WINDOW_SECONDS;
        throw new HttpException(
          {
            statusCode: HttpStatus.TOO_MANY_REQUESTS,
            message: `Too many attempts. Please wait ${retryAfterSeconds} seconds and try again.`,
            retryAfterSeconds,
          },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }

      const totalCount = await this.redisService.incr(totalKey);
      if (totalCount === 1) {
        await this.redisService.expire(totalKey, WINDOW_SECONDS);
      }
      if (totalCount > MAX_TOTAL_ATTEMPTS) {
        const remainingTtl = await this.redisService.ttl(totalKey);
        const retryAfterSeconds = remainingTtl > 0 ? remainingTtl : WINDOW_SECONDS;
        throw new HttpException(
          {
            statusCode: HttpStatus.TOO_MANY_REQUESTS,
            message: `Too many attempts. Please wait ${retryAfterSeconds} seconds and try again.`,
            retryAfterSeconds,
          },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
    });
  }

  private async recordVerifyCodeFailure(clientIp: string, slug: string): Promise<void> {
    const WINDOW_SECONDS = 600;
    const LOCKOUT_THRESHOLD = 30;
    const LOCKOUT_SECONDS = 1800;

    const ipKey = clientIp || 'unknown';
    const failKey = `ticket_code_rl:${ipKey}:${slug}`;
    const lockKey = `ticket_code_lock:${ipKey}:${slug}`;

    await this.withRedisFailClosed(async () => {
      const failCount = await this.redisService.incr(failKey);
      if (failCount === 1) {
        await this.redisService.expire(failKey, WINDOW_SECONDS);
      }
      if (failCount >= LOCKOUT_THRESHOLD) {
        await this.redisService.set(lockKey, '1', LOCKOUT_SECONDS);
      }
    });
  }

  async verifyCommunityCode(slug: string, rawCode: string, clientIp: string) {
    const normalizedSlug = slug.trim().toLowerCase();
    await this.checkVerifyCodeRateLimit(clientIp, normalizedSlug);

    const normalizedCode = (rawCode ?? '').trim().toUpperCase();
    const candidateDigest = crypto.createHash('sha256').update(normalizedCode).digest();
    const dummyDigest = crypto.createHash('sha256').update('__MEETDAY_DUMMY_CODE__').digest();

    const event = await this.prisma.event.findFirst({
      where: {
        slug: normalizedSlug,
        kind: EventKind.TICKETED_ONLY,
        status: EventStatus.PUBLISHED,
      },
      select: {
        id: true,
        eventDate: true,
        endDate: true,
        startTime: true,
        endTime: true,
        communityEligibilities: {
          select: {
            id: true,
            hostProfileId: true,
            partnerName: true,
            isPartner: true,
            isComplimentary: true,
            communityCode: true,
            isActive: true,
            hostProfile: {
              select: {
                communityName: true,
                displayName: true,
              },
            },
          },
        },
      },
    });

    const candidates = event?.communityEligibilities ?? [];
    let matched: (typeof candidates)[number] | null = null;

    if (candidates.length === 0 || !normalizedCode) {
      crypto.timingSafeEqual(candidateDigest, dummyDigest);
    } else {
      for (const el of candidates) {
        const rowDigest = crypto.createHash('sha256').update(el.communityCode).digest();
        const isMatch = crypto.timingSafeEqual(candidateDigest, rowDigest);
        if (isMatch && el.isActive && !matched) {
          matched = el;
        }
      }
    }

    if (!event || !matched) {
      await this.recordVerifyCodeFailure(clientIp, normalizedSlug);
      throw new UnauthorizedException('Invalid code');
    }
    if (hasEventEnded(event)) {
      throw new BadRequestException('Event has ended');
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const ttlSeconds = this.getTokenTtlSeconds();
    const exp = nowSec + ttlSeconds;
    const accessToken = this.signCommunityAccessToken({
      eventId: event.id,
      eligibilityId: matched.id,
      codeHash: this.hashCommunityCode(matched.communityCode),
      iat: nowSec,
      exp,
    });

    return {
      accessToken,
      expiresAt: new Date(exp * 1000).toISOString(),
      expiresInSeconds: ttlSeconds,
      isPartner: matched.isPartner || !matched.hostProfileId,
      isComplimentary: matched.isComplimentary && (matched.isPartner || !matched.hostProfileId),
      communityName:
        matched.isPartner || !matched.hostProfile
          ? matched.partnerName || 'Partner'
          : matched.hostProfile.communityName || matched.hostProfile.displayName || 'Community Partner',
    };
  }

  async getTicketedEventTickets(slug: string, accessToken?: string) {
    const payload = this.verifyCommunityAccessToken(accessToken);
    const normalizedSlug = slug.trim().toLowerCase();

    const event = await this.prisma.event.findFirst({
      where: {
        slug: normalizedSlug,
        kind: EventKind.TICKETED_ONLY,
        status: EventStatus.PUBLISHED,
      },
      select: {
        id: true,
        slug: true,
        eventDate: true,
        endDate: true,
        startTime: true,
        endTime: true,
        tickets: {
          orderBy: { price: 'asc' },
          select: {
            id: true,
            name: true,
            description: true,
            price: true,
            isFree: true,
            totalCapacity: true,
            soldCount: true,
          },
        },
      },
    });

    if (!event) {
      throw new NotFoundException('Event not found');
    }
    if (hasEventEnded(event)) {
      throw new BadRequestException('Event has ended');
    }
    if (payload.eventId !== event.id) {
      throw new ForbiddenException('Access token is not valid for this event');
    }

    const eligibility = await this.prisma.communityEventEligibility.findUnique({
      where: { id: payload.eligibilityId },
      select: {
        id: true,
        eventId: true,
        hostProfileId: true,
        partnerName: true,
        isPartner: true,
        isComplimentary: true,
        communityCode: true,
        isActive: true,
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
          },
        },
      },
    });

    this.assertActiveEligibilityAndCode(eligibility, event.id, payload.codeHash);

    const remainingCap =
      eligibility.maxTickets !== null
        ? Math.max(0, eligibility.maxTickets - eligibility.soldCount)
        : null;
    const capByTicketId = new Map(
      (eligibility.ticketCaps ?? []).map((cap) => [cap.ticketId, cap]),
    );

    const now = new Date();
    const isPartnerRow = eligibility.isPartner || !eligibility.hostProfileId;
    const isComplimentaryRow = isPartnerRow && eligibility.isComplimentary;
    const rawCoupons =
      !isComplimentaryRow && eligibility.hostProfileId && this.prisma.coupon?.findMany
        ? await this.prisma.coupon.findMany({
            where: {
              eventId: event.id,
              target: 'ATTENDEE',
              isActive: true,
              communityEligibilities: {
                some: { hostProfileId: eligibility.hostProfileId },
              },
              AND: [
                { OR: [{ validFrom: null }, { validFrom: { lte: now } }] },
                { OR: [{ validUntil: null }, { validUntil: { gte: now } }] },
              ],
            },
            orderBy: [{ minOrderValue: 'asc' }, { discountValue: 'desc' }],
            select: {
              code: true,
              description: true,
              discountType: true,
              discountValue: true,
              minOrderValue: true,
              maxDiscountAmount: true,
              maxUsages: true,
              usageCount: true,
            },
          })
        : [];

    const availableCoupons = rawCoupons
      .filter((c) => c.maxUsages === null || c.usageCount < c.maxUsages)
      .map((c) => ({
        code: c.code,
        description: c.description ?? null,
        discountType: c.discountType,
        discountValue: Number(c.discountValue),
        minOrderValue: c.minOrderValue !== null ? Number(c.minOrderValue) : null,
        maxDiscountAmount: c.maxDiscountAmount !== null ? Number(c.maxDiscountAmount) : null,
      }));

    return {
      eventId: event.id,
      slug: event.slug,
      isPartner: isPartnerRow,
      isComplimentary: isComplimentaryRow,
      communityName:
        isPartnerRow || !eligibility.hostProfile
          ? eligibility.partnerName || 'Partner'
          : eligibility.hostProfile.communityName ||
            eligibility.hostProfile.displayName ||
            'Community Partner',
      remainingCap,
      maxQuantityPerOrder: isComplimentaryRow
        ? Math.min(this.getMaxQuantityPerOrder(), 2)
        : this.getMaxQuantityPerOrder(),
      expiresAt: new Date(payload.exp * 1000).toISOString(),
      availableCoupons,
      tiers: event.tickets.map((t) => {
        const tierGlobalAvailable = Math.max(0, t.totalCapacity - t.soldCount);
        const tierCap = capByTicketId.get(t.id);
        const communityRemainingCap =
          tierCap && tierCap.maxTickets !== null
            ? Math.max(0, tierCap.maxTickets - tierCap.soldCount)
            : null;
        const available =
          communityRemainingCap !== null
            ? Math.min(tierGlobalAvailable, communityRemainingCap)
            : tierGlobalAvailable;
        return {
          id: t.id,
          name: t.name,
          description: t.description,
          price: Number(t.price),
          isFree: t.isFree,
          available,
          isSoldOut: available <= 0,
          communityCap: tierCap?.maxTickets ?? null,
          communityRemainingCap,
        };
      }),
    };
  }

  /**
   * Validates the x-community-access token for order/coupon operations on a TICKETED_ONLY event.
   * Always throws ForbiddenException (403) when the token is missing, invalid, expired,
   * scoped to a different event, or backed by an inactive eligibility record.
   */
  async assertCommunityAccessForOrder(eventId: string, accessToken?: string) {
    let payload: { eventId: string; eligibilityId: string; codeHash: string; exp: number };
    try {
      payload = this.verifyCommunityAccessToken(accessToken);
    } catch (err) {
      const msg =
        err instanceof UnauthorizedException
          ? err.message
          : 'Valid community access token required';
      throw new ForbiddenException(msg);
    }

    if (payload.eventId !== eventId) {
      throw new ForbiddenException('Access token is not valid for this event');
    }

    const eligibility = await this.prisma.communityEventEligibility.findUnique({
      where: { id: payload.eligibilityId },
      select: {
        id: true,
        eventId: true,
        hostProfileId: true,
        partnerName: true,
        isPartner: true,
        isComplimentary: true,
        communityCode: true,
        maxTickets: true,
        soldCount: true,
        isActive: true,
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
          },
        },
      },
    });

    this.assertActiveEligibilityAndCode(eligibility, eventId, payload.codeHash);

    const activeEligibility = eligibility!;
    const isPartnerRow = activeEligibility.isPartner || !activeEligibility.hostProfileId;
    const isComplimentaryRow = isPartnerRow && activeEligibility.isComplimentary;
    return {
      id: activeEligibility.id,
      eventId: activeEligibility.eventId,
      hostProfileId: activeEligibility.hostProfileId,
      isPartner: isPartnerRow,
      isComplimentary: isComplimentaryRow,
      communityCode: activeEligibility.communityCode,
      maxTickets: activeEligibility.maxTickets,
      soldCount: activeEligibility.soldCount,
      ticketCaps: activeEligibility.ticketCaps ?? [],
      communityName:
        isPartnerRow || !activeEligibility.hostProfile
          ? activeEligibility.partnerName || 'Partner'
          : activeEligibility.hostProfile.communityName ||
            activeEligibility.hostProfile.displayName ||
            'Community Partner',
      maxQuantityPerOrder: isComplimentaryRow
        ? Math.min(this.getMaxQuantityPerOrder(), 2)
        : this.getMaxQuantityPerOrder(),
    };
  }
}
