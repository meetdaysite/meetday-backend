import { Test } from '@nestjs/testing';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { getQueueToken } from '@nestjs/bull';
import { ConfigService } from '@nestjs/config';
import { OrdersService } from './orders.service';
import { PrismaService } from '../../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { AuditLogService } from '../audit-log/audit-log.service';
import { EventsVibeService } from '../events/events-vibe.service';
import { CommunityMembersService } from '../communities/community-members.service';
import { RedisService } from '../../common/redis/redis.service';
import { RefundsService } from '../refunds/refunds.service';
import { TicketPdfService } from './ticket-pdf.service';
import { InvoicePdfService } from './invoice-pdf.service';
import { EventsService } from '../events/events.service';
import { OrderMailProcessor } from './processors/order-mail.processor';
import { MailService } from '../../common/mail/mail.service';
import { escapeCsvCell } from '../admin/admin.service';

// ── Helpers ──────────────────────────────────────────────────────────────────

function makePrisma() {
  const prisma: any = {
    user: { findUnique: jest.fn() },
    event: { findUnique: jest.fn() },
    eventTicket: { findMany: jest.fn(), findUnique: jest.fn() },
    orderItem: { aggregate: jest.fn() },
    coupon: { findUnique: jest.fn() },
    order: {
      findUnique: jest.fn(),
      findMany: jest.fn(),
      count: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    subscriptionPlan: { findUnique: jest.fn() },
    platformConfig: { findUnique: jest.fn().mockResolvedValue(null) },
    hostFeePromoUsage: { findFirst: jest.fn().mockResolvedValue(null) },
    hostFeePromo: { findFirst: jest.fn().mockResolvedValue(null) },
    communityEventEligibility: { findUnique: jest.fn() },
    communityEventTicketCap: { findUnique: jest.fn().mockResolvedValue(null) },
  };
  prisma.$executeRaw = jest.fn().mockResolvedValue(1);
  prisma.$transaction = jest.fn().mockImplementation(async (fn: any) => fn(prisma));
  prisma.order.updateMany.mockResolvedValue({ count: 1 });
  return prisma;
}

const mockNotifications = { create: jest.fn().mockResolvedValue(undefined) };
const mockMailQueue = { add: jest.fn().mockResolvedValue(undefined) };
const mockAuditLog = { log: jest.fn() };
const mockVibeService = { recomputeCrowdPulse: jest.fn().mockResolvedValue(undefined) };
const mockConfig = { get: jest.fn().mockReturnValue('development') };
const mockCommunityMembers = { recomputeForEvent: jest.fn().mockResolvedValue(undefined) };
const mockRedis = {
  get: jest.fn().mockResolvedValue(null),
  set: jest.fn().mockResolvedValue(undefined),
  ttl: jest.fn().mockResolvedValue(45),
};
const mockRefunds = { initiateCancellation: jest.fn() };
const mockTicketPdf = { getDownloadUrl: jest.fn() };
const mockInvoicePdf = { getDownloadUrl: jest.fn() };

// ── Fixtures ──────────────────────────────────────────────────────────────────

const userId = 'user-uuid';
const eventId = 'event-uuid';
const ticketId = 'ticket-uuid';
const orderId = 'order-uuid';

const buyer = { id: userId, firstName: 'Riya', lastName: 'Sen', email: 'riya@example.com', phone: null };

const publishedEvent = {
  id: eventId,
  status: 'PUBLISHED',
  eventDate: new Date(Date.now() + 86400_000), // tomorrow
  platformFeeWaived: false,
  hostProfile: {
    approvalStatus: 'APPROVED',
    subscriptions: [{ lockedFeeRate: 0.05 }],
  },
};

const ticket = {
  id: ticketId,
  eventId,
  name: 'General',
  price: '500',
  totalCapacity: 100,
  soldCount: 0,
  maxPerPerson: null,
  saleStartDate: null,
  saleEndDate: null,
};

const confirmedOrder = {
  id: orderId,
  userId,
  eventId,
  status: 'CONFIRMED',
  totalAmount: '590',
  couponId: null,
  items: [
    {
      id: 'item-uuid',
      ticketId,
      quantity: 1,
      cancelledCount: 0,
      attendees: [{ id: 'attendee-uuid' }],
    },
  ],
  event: {
    eventDate: new Date(Date.now() + 86400_000 * 7), // 7 days away — well inside any cutoff window
    refundPolicy: { type: 'FULL', cutoffHours: 24, refundPercent: null },
  },
};

// ── Test suite ────────────────────────────────────────────────────────────────

describe('OrdersService', () => {
  let service: OrdersService;
  let prisma: ReturnType<typeof makePrisma>;

  beforeEach(async () => {
    prisma = makePrisma();

    const module = await Test.createTestingModule({
      providers: [
        OrdersService,
        { provide: PrismaService, useValue: prisma },
        { provide: NotificationsService, useValue: mockNotifications },
        { provide: ConfigService, useValue: mockConfig },
        { provide: getQueueToken('mail'), useValue: mockMailQueue },
        { provide: AuditLogService, useValue: mockAuditLog },
        { provide: EventsVibeService, useValue: mockVibeService },
        { provide: CommunityMembersService, useValue: mockCommunityMembers },
        { provide: RedisService, useValue: mockRedis },
        { provide: RefundsService, useValue: mockRefunds },
        { provide: TicketPdfService, useValue: mockTicketPdf },
        { provide: InvoicePdfService, useValue: mockInvoicePdf },
      ],
    }).compile();

    service = module.get(OrdersService);
    jest.clearAllMocks();
    mockConfig.get.mockReturnValue('development');
  });

  // ── createOrder ───────────────────────────────────────────────────────────

  describe('createOrder()', () => {
    const dto = { eventId, items: [{ ticketId, quantity: 1 }] };

    beforeEach(() => {
      prisma.user.findUnique.mockResolvedValue(buyer);
      prisma.event.findUnique.mockResolvedValue(publishedEvent);
      prisma.eventTicket.findMany.mockResolvedValue([ticket]);
      prisma.order.findUnique.mockResolvedValue(null); // booking ID uniqueness check
      prisma.order.create = jest.fn().mockResolvedValue({ id: orderId, bookingId: 'MDAY-AA-BB', items: [] });
    });

    it('creates an order and returns it', async () => {
      const result = await service.createOrder(userId, dto);
      expect(prisma.$transaction).toHaveBeenCalled();
      expect(result).toMatchObject({ id: orderId });
    });

    it('throws NotFoundException when user does not exist', async () => {
      prisma.user.findUnique.mockResolvedValue(null);
      await expect(service.createOrder(userId, dto)).rejects.toThrow(NotFoundException);
    });

    it('throws NotFoundException when event does not exist', async () => {
      prisma.event.findUnique.mockResolvedValue(null);
      await expect(service.createOrder(userId, dto)).rejects.toThrow(NotFoundException);
    });

    it('throws BadRequestException when event is not PUBLISHED', async () => {
      prisma.event.findUnique.mockResolvedValue({ ...publishedEvent, status: 'DRAFT' });
      await expect(service.createOrder(userId, dto)).rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException when host is suspended', async () => {
      prisma.event.findUnique.mockResolvedValue({
        ...publishedEvent,
        hostProfile: { approvalStatus: 'SUSPENDED', subscriptions: [] },
      });
      await expect(service.createOrder(userId, dto)).rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException when event has already passed', async () => {
      prisma.event.findUnique.mockResolvedValue({
        ...publishedEvent,
        eventDate: new Date(Date.now() - 86400_000),
      });
      await expect(service.createOrder(userId, dto)).rejects.toThrow(BadRequestException);
    });

    it('throws NotFoundException when ticket does not belong to event', async () => {
      prisma.eventTicket.findMany.mockResolvedValue([]); // no matching tickets
      await expect(service.createOrder(userId, dto)).rejects.toThrow(NotFoundException);
    });

    it('throws BadRequestException when sale has not started yet', async () => {
      prisma.eventTicket.findMany.mockResolvedValue([{
        ...ticket,
        saleStartDate: new Date(Date.now() + 3600_000),
      }]);
      await expect(service.createOrder(userId, dto)).rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException when sale has ended', async () => {
      prisma.eventTicket.findMany.mockResolvedValue([{
        ...ticket,
        saleEndDate: new Date(Date.now() - 3600_000),
      }]);
      await expect(service.createOrder(userId, dto)).rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException when quantity exceeds maxPerPerson', async () => {
      prisma.eventTicket.findMany.mockResolvedValue([{ ...ticket, maxPerPerson: 2 }]);
      prisma.orderItem.aggregate.mockResolvedValue({ _sum: { quantity: 0 } });
      await expect(service.createOrder(userId, { ...dto, items: [{ ticketId, quantity: 3 }] }))
        .rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException when user already holds max tickets', async () => {
      prisma.eventTicket.findMany.mockResolvedValue([{ ...ticket, maxPerPerson: 2 }]);
      prisma.orderItem.aggregate.mockResolvedValue({ _sum: { quantity: 2 } });
      await expect(service.createOrder(userId, dto)).rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException when group attendee details are missing', async () => {
      await expect(
        service.createOrder(userId, {
          ...dto,
          items: [{ ticketId, quantity: 2, groupAttendees: [] }],
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException on duplicate attendee email', async () => {
      const twoTickets = [
        { ticketId, quantity: 2, groupAttendees: [{ fullName: 'A', email: 'dup@test.com' }] },
        { ticketId: 'ticket-2', quantity: 2, groupAttendees: [{ fullName: 'B', email: 'dup@test.com' }] },
      ];
      prisma.eventTicket.findMany.mockResolvedValue([ticket, { ...ticket, id: 'ticket-2' }]);
      await expect(service.createOrder(userId, { eventId, items: twoTickets }))
        .rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException when coupon is inactive', async () => {
      prisma.coupon.findUnique.mockResolvedValue({ isActive: false });
      await expect(service.createOrder(userId, { ...dto, couponCode: 'BAD' }))
        .rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException when coupon is not for ATTENDEE', async () => {
      prisma.coupon.findUnique.mockResolvedValue({ isActive: true, target: 'HOST' });
      await expect(service.createOrder(userId, { ...dto, couponCode: 'HOST50' }))
        .rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException when coupon is for a different event', async () => {
      prisma.coupon.findUnique.mockResolvedValue({
        isActive: true,
        target: 'ATTENDEE',
        validFrom: null,
        validUntil: null,
        maxUsages: null,
        usageCount: 0,
        maxUsagesPerUser: null,
        eventId: 'other-event-id',
        discountType: 'FLAT',
        discountValue: 100,
        id: 'coupon-id',
      });
      await expect(service.createOrder(userId, { ...dto, couponCode: 'LOCKED' }))
        .rejects.toThrow(BadRequestException);
    });

    it('throws ConflictException when capacity is exhausted inside transaction', async () => {
      prisma.$executeRaw.mockResolvedValue(0); // no rows updated = sold out
      prisma.eventTicket.findUnique.mockResolvedValue({ soldCount: 100, totalCapacity: 100 });
      await expect(service.createOrder(userId, dto)).rejects.toThrow(ConflictException);
    });

    it('applies PERCENTAGE coupon discount correctly', async () => {
      const coupon = {
        id: 'c1', target: 'ATTENDEE', discountType: 'PERCENTAGE', discountValue: 10,
        isActive: true, validFrom: null, validUntil: null, maxUsages: null,
        usageCount: 0, maxUsagesPerUser: null, maxDiscountAmount: null, minOrderValue: null, eventId: null,
      };
      prisma.coupon.findUnique.mockResolvedValue(coupon);
      prisma.$executeRaw.mockResolvedValue(1);
      let capturedData: any;
      prisma.order.create = jest.fn().mockImplementation(({ data }: any) => {
        capturedData = data;
        return Promise.resolve({ id: orderId, bookingId: 'MDAY-AA-BB', items: [] });
      });

      await service.createOrder(userId, { ...dto, couponCode: 'SAVE10' });
      // 10% of 500 = 50 discount
      expect(capturedData.discountAmount).toBe(50);
    });

    it('caps FLAT discount at subtotal', async () => {
      const coupon = {
        id: 'c2', target: 'ATTENDEE', discountType: 'FLAT', discountValue: 9999,
        isActive: true, validFrom: null, validUntil: null, maxUsages: null,
        usageCount: 0, maxUsagesPerUser: null, maxDiscountAmount: null, minOrderValue: null, eventId: null,
      };
      prisma.coupon.findUnique.mockResolvedValue(coupon);
      prisma.$executeRaw.mockResolvedValue(1);
      let capturedData: any;
      prisma.order.create = jest.fn().mockImplementation(({ data }: any) => {
        capturedData = data;
        return Promise.resolve({ id: orderId, bookingId: 'MDAY-AA-BB', items: [] });
      });

      await service.createOrder(userId, { ...dto, couponCode: 'SAVE9999' });
      expect(capturedData.discountAmount).toBe(500); // capped at subtotal
    });
  });

  // ── mockConfirm ───────────────────────────────────────────────────────────

  describe('mockConfirm()', () => {
    const pendingOrder = {
      id: orderId,
      userId,
      eventId,
      status: 'PENDING_PAYMENT',
      event: { status: 'PUBLISHED' },
      items: [{ ticket: { name: 'General', saleStartDate: null, saleEndDate: null } }],
    };

    beforeEach(() => {
      prisma.order.findUnique.mockResolvedValue(pendingOrder);
      prisma.order.update.mockResolvedValue({ ...pendingOrder, status: 'CONFIRMED' });
    });

    it('confirms the order and returns success message', async () => {
      const result = await service.mockConfirm(orderId, userId);
      expect(prisma.order.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: orderId, status: 'PENDING_PAYMENT' },
          data: expect.objectContaining({ status: 'CONFIRMED' }),
        }),
      );
      expect(result).toEqual({ message: 'Order confirmed' });
    });

    it('throws ForbiddenException in production', async () => {
      mockConfig.get.mockReturnValue('production');
      await expect(service.mockConfirm(orderId, userId)).rejects.toThrow(ForbiddenException);
    });

    it('throws NotFoundException when order does not exist', async () => {
      prisma.order.findUnique.mockResolvedValue(null);
      await expect(service.mockConfirm(orderId, userId)).rejects.toThrow(NotFoundException);
    });

    it('throws ForbiddenException when user does not own the order', async () => {
      prisma.order.findUnique.mockResolvedValue({ ...pendingOrder, userId: 'someone-else' });
      await expect(service.mockConfirm(orderId, userId)).rejects.toThrow(ForbiddenException);
    });

    it('throws BadRequestException when order is already confirmed', async () => {
      prisma.order.findUnique.mockResolvedValue({ ...pendingOrder, status: 'CONFIRMED' });
      await expect(service.mockConfirm(orderId, userId)).rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException when event is no longer published', async () => {
      prisma.order.findUnique.mockResolvedValue({ ...pendingOrder, event: { status: 'CANCELLED' } });
      await expect(service.mockConfirm(orderId, userId)).rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException when ticket sale has ended', async () => {
      prisma.order.findUnique.mockResolvedValue({
        ...pendingOrder,
        items: [{ ticket: { name: 'VIP', saleStartDate: null, saleEndDate: new Date(Date.now() - 3600_000) } }],
      });
      await expect(service.mockConfirm(orderId, userId)).rejects.toThrow(BadRequestException);
    });
  });

  // ── getOrderById ──────────────────────────────────────────────────────────

  describe('getOrderById()', () => {
    it('returns the order when found and owned by user', async () => {
      prisma.order.findUnique.mockResolvedValue({ id: orderId, userId, items: [] });
      const result = await service.getOrderById(orderId, userId);
      expect(result).toMatchObject({ id: orderId });
    });

    it('throws NotFoundException when order does not exist', async () => {
      prisma.order.findUnique.mockResolvedValue(null);
      await expect(service.getOrderById(orderId, userId)).rejects.toThrow(NotFoundException);
    });

    it('throws ForbiddenException when user does not own the order', async () => {
      prisma.order.findUnique.mockResolvedValue({ id: orderId, userId: 'other-user', items: [] });
      await expect(service.getOrderById(orderId, userId)).rejects.toThrow(ForbiddenException);
    });
  });

  // ── getTicketDownloadUrl ──────────────────────────────────────────────────

  describe('getTicketDownloadUrl()', () => {
    it('returns the presigned URL for a confirmed order owned by the user', async () => {
      prisma.order.findUnique.mockResolvedValue({ userId, status: 'CONFIRMED' });
      mockTicketPdf.getDownloadUrl.mockResolvedValue('https://cdn.example.com/ticket.pdf');

      const result = await service.getTicketDownloadUrl(orderId, userId);
      expect(mockTicketPdf.getDownloadUrl).toHaveBeenCalledWith(orderId);
      expect(result).toEqual({ url: 'https://cdn.example.com/ticket.pdf' });
    });

    it('allows download for a partially-refunded order', async () => {
      prisma.order.findUnique.mockResolvedValue({ userId, status: 'PARTIALLY_REFUNDED' });
      mockTicketPdf.getDownloadUrl.mockResolvedValue('https://cdn.example.com/ticket.pdf');
      await expect(service.getTicketDownloadUrl(orderId, userId)).resolves.toEqual({
        url: 'https://cdn.example.com/ticket.pdf',
      });
    });

    it('throws NotFoundException when order does not exist', async () => {
      prisma.order.findUnique.mockResolvedValue(null);
      await expect(service.getTicketDownloadUrl(orderId, userId)).rejects.toThrow(NotFoundException);
    });

    it('throws ForbiddenException when user does not own the order', async () => {
      prisma.order.findUnique.mockResolvedValue({ userId: 'other-user', status: 'CONFIRMED' });
      await expect(service.getTicketDownloadUrl(orderId, userId)).rejects.toThrow(ForbiddenException);
    });

    it('throws BadRequestException when the order is not confirmed', async () => {
      prisma.order.findUnique.mockResolvedValue({ userId, status: 'PENDING_PAYMENT' });
      await expect(service.getTicketDownloadUrl(orderId, userId)).rejects.toThrow(BadRequestException);
      expect(mockTicketPdf.getDownloadUrl).not.toHaveBeenCalled();
    });
  });

  // ── getInvoiceDownloadUrl ─────────────────────────────────────────────────

  describe('getInvoiceDownloadUrl()', () => {
    it('returns the presigned URL for a confirmed order owned by the user', async () => {
      prisma.order.findUnique.mockResolvedValue({ userId, status: 'CONFIRMED' });
      mockInvoicePdf.getDownloadUrl.mockResolvedValue('https://cdn.example.com/invoice.pdf');

      const result = await service.getInvoiceDownloadUrl(orderId, userId);
      expect(mockInvoicePdf.getDownloadUrl).toHaveBeenCalledWith(orderId);
      expect(result).toEqual({ url: 'https://cdn.example.com/invoice.pdf' });
    });

    it('allows download for a partially-refunded order', async () => {
      prisma.order.findUnique.mockResolvedValue({ userId, status: 'PARTIALLY_REFUNDED' });
      mockInvoicePdf.getDownloadUrl.mockResolvedValue('https://cdn.example.com/invoice.pdf');
      await expect(service.getInvoiceDownloadUrl(orderId, userId)).resolves.toEqual({
        url: 'https://cdn.example.com/invoice.pdf',
      });
    });

    it('throws NotFoundException when order does not exist', async () => {
      prisma.order.findUnique.mockResolvedValue(null);
      await expect(service.getInvoiceDownloadUrl(orderId, userId)).rejects.toThrow(NotFoundException);
    });

    it('throws ForbiddenException when user does not own the order', async () => {
      prisma.order.findUnique.mockResolvedValue({ userId: 'other-user', status: 'CONFIRMED' });
      await expect(service.getInvoiceDownloadUrl(orderId, userId)).rejects.toThrow(ForbiddenException);
    });

    it('throws BadRequestException when the order is not confirmed', async () => {
      prisma.order.findUnique.mockResolvedValue({ userId, status: 'PENDING_PAYMENT' });
      await expect(service.getInvoiceDownloadUrl(orderId, userId)).rejects.toThrow(BadRequestException);
      expect(mockInvoicePdf.getDownloadUrl).not.toHaveBeenCalled();
    });
  });

  // ── getMyOrders ───────────────────────────────────────────────────────────

  describe('getMyOrders()', () => {
    it('returns paginated orders with total', async () => {
      prisma.order.findMany.mockResolvedValue([{ id: orderId }]);
      prisma.order.count.mockResolvedValue(1);

      const result = await service.getMyOrders(userId);
      expect(result).toEqual({ orders: [{ id: orderId }], total: 1, page: 1, limit: 20 });
    });
  });

  // ── cancelOrder ───────────────────────────────────────────────────────────

  describe('cancelOrder()', () => {
    beforeEach(() => {
      prisma.order.findUnique.mockResolvedValue(confirmedOrder);
      mockRefunds.initiateCancellation.mockResolvedValue({ id: 'refund-uuid', totalAmount: 59000 });
    });

    it('delegates to refundsService and returns refund metadata', async () => {
      const result = await service.cancelOrder(orderId, userId);
      expect(mockRefunds.initiateCancellation).toHaveBeenCalledWith(
        orderId,
        [{ orderItemId: 'item-uuid', quantity: 1, attendeeIds: ['attendee-uuid'] }],
        'USER_CANCELLED',
        userId,
      );
      expect(result).toMatchObject({ message: 'Cancellation initiated', refundId: 'refund-uuid', refundAmountPaise: 59000 });
    });

    it('throws NotFoundException when order does not exist', async () => {
      prisma.order.findUnique.mockResolvedValue(null);
      await expect(service.cancelOrder(orderId, userId)).rejects.toThrow(NotFoundException);
    });

    it('throws ForbiddenException when user does not own the order', async () => {
      prisma.order.findUnique.mockResolvedValue({ ...confirmedOrder, userId: 'other' });
      await expect(service.cancelOrder(orderId, userId)).rejects.toThrow(ForbiddenException);
    });

    it('throws BadRequestException when order is not CONFIRMED or PARTIALLY_REFUNDED', async () => {
      prisma.order.findUnique.mockResolvedValue({ ...confirmedOrder, status: 'PENDING_PAYMENT' });
      await expect(service.cancelOrder(orderId, userId)).rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException when no active tickets remain', async () => {
      prisma.order.findUnique.mockResolvedValue({
        ...confirmedOrder,
        items: [{ id: 'item-uuid', ticketId, quantity: 1, cancelledCount: 1, attendees: [] }],
      });
      await expect(service.cancelOrder(orderId, userId)).rejects.toThrow(BadRequestException);
    });
  });

  // ── Slice 2: TICKETED_ONLY community ticketing ─────────────────────────────

  describe('Slice 2: TICKETED_ONLY community orders', () => {
    let ticketedService: OrdersService;
    const mockEventsService = {
      assertCommunityAccessForOrder: jest.fn(),
    };

    const ticketedEvent = {
      id: eventId,
      kind: 'TICKETED_ONLY',
      status: 'PUBLISHED',
      eventDate: new Date(Date.now() + 86400_000),
      endDate: null,
      platformFeeWaived: true,
      hostProfile: null,
    };

    const eligibilityCtx = {
      id: 'elig-uuid',
      eventId,
      hostProfileId: 'host-uuid',
      communityCode: 'COMMCODE',
      maxTickets: 10,
      soldCount: 2,
      communityName: 'Alpha Runners',
      maxQuantityPerOrder: 5,
    };

    const ticketedTier = {
      ...ticket,
      price: '400',
      isFree: false,
      totalCapacity: 20,
      soldCount: 5,
    };

    beforeEach(async () => {
      prisma = makePrisma();
      const module = await Test.createTestingModule({
        providers: [
          OrdersService,
          { provide: PrismaService, useValue: prisma },
          { provide: NotificationsService, useValue: mockNotifications },
          { provide: ConfigService, useValue: mockConfig },
          { provide: getQueueToken('mail'), useValue: mockMailQueue },
          { provide: AuditLogService, useValue: mockAuditLog },
          { provide: EventsVibeService, useValue: mockVibeService },
          { provide: CommunityMembersService, useValue: mockCommunityMembers },
          { provide: RedisService, useValue: mockRedis },
          { provide: RefundsService, useValue: mockRefunds },
          { provide: TicketPdfService, useValue: mockTicketPdf },
          { provide: InvoicePdfService, useValue: mockInvoicePdf },
          { provide: EventsService, useValue: mockEventsService },
        ],
      }).compile();

      ticketedService = module.get(OrdersService);
      jest.clearAllMocks();
      mockConfig.get.mockReturnValue('INCLUSIVE');
      prisma.user.findUnique.mockResolvedValue(buyer);
      prisma.event.findUnique.mockResolvedValue(ticketedEvent);
      prisma.eventTicket.findMany.mockResolvedValue([ticketedTier]);
      prisma.order.findUnique.mockResolvedValue(null);
      prisma.order.create.mockImplementation(async ({ data }: any) => ({ id: orderId, ...data }));
      mockEventsService.assertCommunityAccessForOrder.mockResolvedValue(eligibilityCtx);
    });

    it('rejects order with 403 when community access token is missing or invalid', async () => {
      mockEventsService.assertCommunityAccessForOrder.mockRejectedValue(
        new ForbiddenException('Community access token required'),
      );

      await expect(
        ticketedService.createOrder(userId, {
          eventId,
          items: [{ ticketId, quantity: 2 }],
          buyerName: 'Riya Sen',
          buyerPhone: '+91 9876543210',
        }),
      ).rejects.toThrow(ForbiddenException);
    });

    it('creates N OrderAttendee rows without groupAttendees, computes 5% base fee + 18% GST on base fee, and ignores price tampering', async () => {
      const created = await ticketedService.createOrder(
        userId,
        {
          eventId,
          items: [{ ticketId, quantity: 3 }],
          buyerName: 'Riya Sen',
          buyerPhone: '+91 9876543210',
          price: 1,
          totalAmount: 1,
          email: 'spoofed@evil.com',
        } as any,
        'valid-token',
        true,
        undefined,
        undefined,
        '+919876543210',
      );

      expect(created.subtotal).toBe(1200);
      expect(created.platformFee).toBe(60);
      expect(created.taxAmount).toBe(10.8);
      expect(created.totalAmount).toBe(1270.8);
      expect(created.communityEligibilityId).toBe('elig-uuid');
      expect(created.buyerPhone).toBe('+919876543210');

      const itemData = (created.items as any).create[0];
      expect(itemData.attendees.create).toHaveLength(3);
      expect(itemData.attendees.create[0]).toMatchObject({
        fullName: 'Riya Sen',
        email: 'riya@example.com',
        isLead: true,
      });
      expect(itemData.attendees.create[1].isLead).toBe(false);
      expect(itemData.attendees.create[2].isLead).toBe(false);
    });

    it('waives base fee and GST to 0 when 100% coupon makes base price free, and applies 5% base fee + 18% GST on base fee otherwise', async () => {
      prisma.coupon.findUnique.mockResolvedValue({
        id: 'coup-free',
        target: 'ATTENDEE',
        discountType: 'PERCENTAGE',
        discountValue: 100,
        minOrderValue: null,
        maxDiscountAmount: null,
        isActive: true,
        validFrom: null,
        validUntil: null,
        maxUsages: null,
        usageCount: 0,
        maxUsagesPerUser: null,
        eventId,
        communityEligibilities: [{ id: 'link-1' }],
      });

      const freeOrder = await ticketedService.createOrder(
        userId,
        {
          eventId,
          items: [{ ticketId, quantity: 2 }],
          buyerName: 'Riya Sen',
          buyerPhone: '+919876543210',
          couponCode: 'FREE100',
        },
        'valid-token',
        true,
        undefined,
        undefined,
        '+919876543210',
      );

      expect(freeOrder.subtotal).toBe(800);
      expect(freeOrder.discountAmount).toBe(800);
      expect(freeOrder.platformFee).toBe(0);
      expect(freeOrder.taxAmount).toBe(0);
      expect(freeOrder.totalAmount).toBe(0);

      prisma.coupon.findUnique.mockResolvedValue({
        id: 'coup-10',
        target: 'ATTENDEE',
        discountType: 'PERCENTAGE',
        discountValue: 10,
        minOrderValue: null,
        maxDiscountAmount: null,
        isActive: true,
        validFrom: null,
        validUntil: null,
        maxUsages: null,
        usageCount: 0,
        maxUsagesPerUser: null,
        eventId,
        communityEligibilities: [{ id: 'link-1' }],
      });

      const partialDiscountOrder = await ticketedService.createOrder(
        userId,
        {
          eventId,
          items: [{ ticketId, quantity: 2 }],
          buyerName: 'Riya Sen',
          buyerPhone: '+919876543210',
          couponCode: 'SAVE10',
        },
        'valid-token',
        true,
        undefined,
        undefined,
        '+919876543210',
      );

      expect(partialDiscountOrder.subtotal).toBe(800);
      expect(partialDiscountOrder.discountAmount).toBe(80);
      expect(partialDiscountOrder.netSubtotal).toBe(720);
      // 5% base fee on 800 = 40; 18% GST on base fee 40 = 7.2 -> total 767.2
      expect(partialDiscountOrder.platformFee).toBe(40);
      expect(partialDiscountOrder.taxAmount).toBe(7.2);
      expect(partialDiscountOrder.totalAmount).toBe(767.2);
    });

    it('rejects when community ticket cap is exhausted (pre-check or concurrent race)', async () => {
      mockEventsService.assertCommunityAccessForOrder.mockResolvedValue({
        ...eligibilityCtx,
        maxTickets: 3,
        soldCount: 2,
      });

      await expect(
        ticketedService.createOrder(
          userId,
          {
            eventId,
            items: [{ ticketId, quantity: 2 }],
            buyerName: 'Riya Sen',
            buyerPhone: '+919876543210',
          },
          'valid-token',
          true,
          undefined,
          undefined,
          '+919876543210',
        ),
      ).rejects.toThrow(ConflictException);

      // Now simulate race where pre-check passed but SQL UPDATE returned 0 rows for community cap
      mockEventsService.assertCommunityAccessForOrder.mockResolvedValue({
        ...eligibilityCtx,
        maxTickets: 10,
        soldCount: 8,
      });
      prisma.$executeRaw
        .mockResolvedValueOnce(1) // tier UPDATE succeeds
        .mockResolvedValueOnce(0); // community UPDATE loses race
      prisma.communityEventEligibility.findUnique.mockResolvedValue({
        maxTickets: 10,
        soldCount: 10,
        isActive: true,
      });

      await expect(
        ticketedService.createOrder(
          userId,
          {
            eventId,
            items: [{ ticketId, quantity: 2 }],
            buyerName: 'Riya Sen',
            buyerPhone: '+919876543210',
          },
          'valid-token',
          true,
          undefined,
          undefined,
          '+919876543210',
        ),
      ).rejects.toThrow(ConflictException);
    });

    it('enforces per-tier community cap (community_event_ticket_caps) on createOrder()', async () => {
      mockEventsService.assertCommunityAccessForOrder.mockResolvedValue({
        ...eligibilityCtx,
        maxTickets: null,
        soldCount: 2,
      });
      prisma.$executeRaw
        .mockResolvedValueOnce(1) // event_tickets UPDATE succeeds
        .mockResolvedValueOnce(1) // community_event_eligibilities UPDATE succeeds
        .mockResolvedValueOnce(0); // community_event_ticket_caps UPDATE fails
      prisma.communityEventTicketCap.findUnique.mockResolvedValue({
        maxTickets: 3,
        soldCount: 2,
      });

      await expect(
        ticketedService.createOrder(
          userId,
          {
            eventId,
            items: [{ ticketId, quantity: 2 }],
            buyerName: 'Riya Sen',
            buyerPhone: '+919876543210',
          },
          'valid-token',
          true,
          undefined,
          undefined,
          '+919876543210',
        ),
      ).rejects.toThrow(ConflictException);
    });

    it('validates (community, coupon) pairing and throws "coupon not eligible" for unlinked coupons', async () => {
      prisma.coupon.findUnique.mockResolvedValue({
        id: 'coup-1',
        target: 'ATTENDEE',
        discountType: 'PERCENTAGE',
        discountValue: 10,
        minOrderValue: null,
        maxDiscountAmount: null,
        isActive: true,
        validFrom: null,
        validUntil: null,
        maxUsages: null,
        usageCount: 0,
        maxUsagesPerUser: null,
        eventId,
        communityEligibilities: [], // NOT linked to this community
      });

      await expect(
        ticketedService.validateCoupon(
          userId,
          {
            eventId,
            couponCode: 'OTHERCOMM10',
            items: [{ ticketId, quantity: 2 }],
          },
          'valid-token',
        ),
      ).rejects.toThrow('coupon not eligible');

      // Linked coupon succeeds and returns server totals
      prisma.coupon.findUnique.mockResolvedValue({
        id: 'coup-1',
        target: 'ATTENDEE',
        discountType: 'PERCENTAGE',
        discountValue: 10,
        minOrderValue: null,
        maxDiscountAmount: null,
        isActive: true,
        validFrom: null,
        validUntil: null,
        maxUsages: null,
        usageCount: 0,
        maxUsagesPerUser: null,
        eventId,
        communityEligibilities: [{ id: 'link-1' }],
      });

      const res = await ticketedService.validateCoupon(
        userId,
        {
          eventId,
          couponCode: 'alpha10',
          items: [{ ticketId, quantity: 2 }],
        },
        'valid-token',
      );
      expect(res).toMatchObject({
        valid: true,
        couponCode: 'ALPHA10',
        subtotal: 800,
        discountAmount: 80,
        netSubtotal: 720,
        platformFee: 40,
        taxAmount: 7.2,
        totalAmount: 767.2,
        gstMode: 'ADD',
      });
    });

    it('releases both tier soldCount and community soldCount on expirePendingOrders()', async () => {
      prisma.order.findMany.mockResolvedValue([
        {
          id: orderId,
          couponId: 'coup-1',
          communityEligibilityId: 'elig-uuid',
          items: [{ ticketId, quantity: 3 }],
        },
      ]);

      await ticketedService.expirePendingOrders();

      expect(prisma.order.updateMany).toHaveBeenCalledWith({
        where: { id: orderId, status: 'PENDING_PAYMENT' },
        data: expect.objectContaining({
          status: 'CANCELLED',
          cancellationReason: 'PAYMENT_TIMEOUT',
        }),
      });
      // tier decrement + community eligibility decrement + community tier cap decrement + coupon decrement = 4 raw SQL updates
      expect(prisma.$executeRaw).toHaveBeenCalledTimes(4);
    });

    it('skips host side effects and queues idempotent ticket-confirmation mail on confirmOrder() for TICKETED_ONLY', async () => {
      prisma.order.findUnique.mockResolvedValue({
        id: orderId,
        userId,
        eventId,
        status: 'PENDING_PAYMENT',
        event: {
          kind: 'TICKETED_ONLY',
          status: 'PUBLISHED',
          title: 'Ticketed Concert',
          hostProfile: null,
        },
        items: [{ ticket: { name: 'General', saleStartDate: null, saleEndDate: null } }],
      });
      prisma.order.update.mockResolvedValue({});

      const result = await ticketedService.confirmOrder(orderId, userId, 'pay_123');
      expect(result).toEqual({ message: 'Order confirmed' });
      expect(mockMailQueue.add).toHaveBeenCalledWith(
        'ticket-confirmation',
        { orderId },
        expect.objectContaining({ jobId: `ticket-confirmation:${orderId}` }),
      );
      expect(mockVibeService.recomputeCrowdPulse).not.toHaveBeenCalled();
      expect(mockCommunityMembers.recomputeForEvent).not.toHaveBeenCalled();
      // Only buyer order_confirmed notification is fired
      expect(mockNotifications.create).toHaveBeenCalledTimes(1);
    });

    // ── Slice 3 unit tests ──────────────────────────────────────────────────

    it('rejects unverified Firebase email on TICKETED_ONLY createOrder()', async () => {
      await expect(
        ticketedService.createOrder(
          userId,
          {
            eventId,
            items: [{ ticketId, quantity: 1 }],
            buyerName: 'Unverified Buyer',
            buyerPhone: '+919876543210',
          },
          'valid-token',
          false,
          undefined,
          undefined,
          '+919876543210',
        ),
      ).rejects.toThrow(ForbiddenException);
    });

    it('rejects missing or mismatched verified Firebase phone on TICKETED_ONLY createOrder()', async () => {
      await expect(
        ticketedService.createOrder(
          userId,
          {
            eventId,
            items: [{ ticketId, quantity: 1 }],
            buyerName: 'No Phone Verified',
            buyerPhone: '+919876543210',
          },
          'valid-token',
          true,
          undefined,
          undefined,
          null,
        ),
      ).rejects.toThrow(ForbiddenException);

      await expect(
        ticketedService.createOrder(
          userId,
          {
            eventId,
            items: [{ ticketId, quantity: 1 }],
            buyerName: 'Mismatched Phone',
            buyerPhone: '+919999999999',
          },
          'valid-token',
          true,
          undefined,
          undefined,
          '+919876543210',
        ),
      ).rejects.toThrow(ForbiddenException);
    });

    it('uses TicketedBuyerProfile verifiedEmail and verifiedPhone even when User.email and JWT emailVerified/phone are absent', async () => {
      prisma.user.findUnique.mockResolvedValue({
        id: userId,
        firstName: 'Meetday',
        lastName: 'User',
        email: null,
        phone: null,
      });
      prisma.ticketedBuyerProfile = {
        findUnique: jest.fn().mockResolvedValue({
          verifiedEmail: 'ticketing.only@example.com',
          verifiedPhone: '+918481815738',
          fullName: 'Ashmit C',
        }),
      };

      const created = await ticketedService.createOrder(
        userId,
        {
          eventId,
          items: [{ ticketId, quantity: 1 }],
          buyerName: 'Ashmit C',
          buyerPhone: '+918481815738',
        },
        'valid-token',
        false,
        undefined,
        undefined,
        null,
      );

      expect(created.buyerPhone).toBe('+918481815738');
      const itemData = (created.items as any).create[0];
      expect(itemData.attendees.create[0].email).toBe('ticketing.only@example.com');
      delete prisma.ticketedBuyerProfile;
    });

    it('handleCapturedPaymentWebhook returns already_confirmed on double-confirmation without mutating state', async () => {
      prisma.order.findUnique.mockResolvedValue({
        id: orderId,
        userId,
        eventId,
        status: 'CONFIRMED',
        cancellationReason: null,
        totalAmount: 500,
        couponId: null,
        communityEligibilityId: 'elig-uuid',
        event: { kind: 'TICKETED_ONLY', status: 'PUBLISHED', title: 'Concert', hostProfile: null },
        items: [{ ticketId, quantity: 1 }],
      });

      const outcome = await ticketedService.handleCapturedPaymentWebhook('rzp_o1', 'rzp_p1');
      expect(outcome).toEqual({ outcome: 'already_confirmed', orderId });
      expect(prisma.order.update).not.toHaveBeenCalled();
      expect(mockMailQueue.add).not.toHaveBeenCalled();
    });

    it('handleCapturedPaymentWebhook re-confirms PAYMENT_TIMEOUT order when capacity remains and refunds when exhausted', async () => {
      prisma.order.findUnique.mockResolvedValue({
        id: orderId,
        userId,
        eventId,
        status: 'CANCELLED',
        cancellationReason: 'PAYMENT_TIMEOUT',
        totalAmount: 500,
        couponId: null,
        communityEligibilityId: 'elig-uuid',
        event: { kind: 'TICKETED_ONLY', status: 'PUBLISHED', title: 'Concert', hostProfile: null },
        items: [{ ticketId, quantity: 2 }],
      });
      prisma.$executeRaw.mockResolvedValue(1);
      prisma.order.updateMany.mockResolvedValue({ count: 1 });

      const recovered = await ticketedService.handleCapturedPaymentWebhook('rzp_o1', 'rzp_p1');
      expect(recovered).toEqual({ outcome: 'reconfirmed', orderId });
      expect(mockMailQueue.add).toHaveBeenCalledWith(
        'ticket-confirmation',
        { orderId },
        expect.objectContaining({ jobId: `ticket-confirmation:${orderId}` }),
      );

      // Now simulate exhausted capacity during late recovery
      prisma.$executeRaw.mockResolvedValueOnce(1).mockResolvedValueOnce(0);
      const exhausted = await ticketedService.handleCapturedPaymentWebhook('rzp_o1', 'rzp_p2');
      expect(exhausted).toEqual({
        outcome: 'late_no_capacity',
        orderId,
        userId,
        amountPaise: 50000,
        eventTitle: 'Concert',
      });

      // Now simulate exhausted per-tier community cap during late recovery
      prisma.$executeRaw
        .mockResolvedValueOnce(1)
        .mockResolvedValueOnce(1)
        .mockResolvedValueOnce(0);
      prisma.communityEventTicketCap.findUnique.mockResolvedValueOnce({ maxTickets: 1 });
      const tierCapExhausted = await ticketedService.handleCapturedPaymentWebhook('rzp_o1', 'rzp_p3');
      expect(tierCapExhausted).toEqual({
        outcome: 'late_no_capacity',
        orderId,
        userId,
        amountPaise: 50000,
        eventTitle: 'Concert',
      });
    });

    it('getOrderTickets returns confirmed buyer tickets and resendTicketEmail enforces rate-limit cooldown', async () => {
      prisma.order.findUnique.mockResolvedValue({
        id: orderId,
        bookingId: 'MDAY-AA-BB',
        userId,
        status: 'CONFIRMED',
        totalAmount: 400,
        ticketEmailSentAt: new Date(),
        user: { email: 'riya@example.com' },
        event: {
          id: eventId,
          title: 'Concert',
          eventDate: new Date(),
          endDate: null,
          startTime: '18:00',
          endTime: '21:00',
          venueName: 'Hall',
          city: 'Bengaluru',
        },
        items: [
          {
            id: 'item-1',
            quantity: 2,
            unitPrice: 200,
            ticket: { id: ticketId, name: 'VIP' },
            attendees: [
              { id: 'a1', fullName: 'Riya', email: 'riya@example.com', ticketCode: 'qr-1', isLead: true, checkedInAt: null },
              { id: 'a2', fullName: 'Riya', email: 'riya@example.com', ticketCode: 'qr-2', isLead: false, checkedInAt: null },
            ],
          },
        ],
      });

      const tickets = await ticketedService.getOrderTickets(orderId, userId);
      expect(tickets.tickets).toHaveLength(2);
      expect(tickets.tickets.map((t) => t.ticketCode)).toEqual(['qr-1', 'qr-2']);

      // First resend succeeds
      mockRedis.get.mockResolvedValueOnce(null);
      await ticketedService.resendTicketEmail(orderId, userId);
      expect(mockMailQueue.add).toHaveBeenCalledWith(
        'ticket-confirmation',
        { orderId, resend: true },
        expect.any(Object),
      );

      // Immediate second resend hits 429 cooldown
      mockRedis.get.mockResolvedValueOnce(1);
      await expect(ticketedService.resendTicketEmail(orderId, userId)).rejects.toMatchObject({
        status: 429,
      });
    });

    it('allows any MeetDay role (HOST, SUPER_ADMIN) on TICKETED_ONLY createOrder and validateCoupon while keeping HOST_EVENT restricted to USER', async () => {
      for (const role of ['HOST', 'SUPER_ADMIN']) {
        const created = await ticketedService.createOrder(
          userId,
          {
            eventId,
            items: [{ ticketId, quantity: 1 }],
            buyerName: 'Admin Buyer',
            buyerPhone: '+919876543210',
          },
          'valid-token',
          true,
          [role],
          undefined,
          '+919876543210',
        );
        expect(created.id).toBe(orderId);

        const quote = await ticketedService.validateCoupon(
          userId,
          { eventId, items: [{ ticketId, quantity: 1 }] },
          'valid-token',
          [role],
        );
        expect(quote.platformFee).toBe(20);
        expect(quote.taxAmount).toBe(3.6);
        expect(quote.totalAmount).toBe(423.6);
      }

      // HOST_EVENT still blocks non-USER callers
      prisma.event.findUnique.mockResolvedValue({
        id: eventId,
        kind: 'HOST_EVENT',
        status: 'PUBLISHED',
        eventDate: new Date(Date.now() + 86400_000),
        endDate: null,
        platformFeeWaived: false,
        hostProfile: { id: 'host-uuid', approvalStatus: 'APPROVED', subscriptions: [] },
      });

      await expect(
        ticketedService.createOrder(
          userId,
          {
            eventId,
            items: [{ ticketId, quantity: 1 }],
            buyerName: 'Host Buyer',
            buyerPhone: '9876543210',
          },
          undefined,
          true,
          ['HOST'],
        ),
      ).rejects.toThrow(ForbiddenException);

      await expect(
        ticketedService.validateCoupon(
          userId,
          { eventId, couponCode: 'TEST', items: [{ ticketId, quantity: 1 }] },
          undefined,
          ['SUPER_ADMIN'],
        ),
      ).rejects.toThrow(ForbiddenException);
    });
  });

  describe('Slice 3: OrderMailProcessor & CSV Escaping', () => {
    it('sends ticketed QR email exactly once across concurrent/duplicate jobs and builds N unique QRs', async () => {
      const mockMail = {
        sendTicketConfirmation: jest.fn(),
        sendTicketedOrderConfirmation: jest.fn().mockResolvedValue(undefined),
      } as unknown as MailService;
      const qr1 = Buffer.from('qr-bytes-1');
      const qr2 = Buffer.from('qr-bytes-2');
      const pdfBuf = Buffer.from('%PDF-tickets');
      const mockTickPdf = {
        persistForOrder: jest.fn().mockResolvedValue({ key: 'k', buffer: pdfBuf }),
        generateForOrder: jest.fn().mockResolvedValue(pdfBuf),
        loadTicketedEmailData: jest.fn().mockResolvedValue({
          orderId,
          bookingId: 'MDAY-1111-2222',
          buyerEmail: 'riya@example.com',
          eventTitle: 'Community Fest',
          eventDate: 'Sun, 20 Dec 2026',
          startTime: '18:00',
          endTime: '22:00',
          venueName: 'Hall',
          city: 'Bengaluru',
          totalAmount: 800,
          tierSummary: [{ name: 'General', quantity: 2, unitPrice: 400 }],
          attendees: [
            { id: 'a1', fullName: 'Riya', ticketName: 'General', ticketCode: 'code-1', cid: 'ticket-qr-a1', qrPngBuffer: qr1 },
            { id: 'a2', fullName: 'Riya', ticketName: 'General', ticketCode: 'code-2', cid: 'ticket-qr-a2', qrPngBuffer: qr2 },
          ],
        }),
      } as unknown as TicketPdfService;
      const localPrisma = makePrisma();
      localPrisma.order.findUnique.mockResolvedValue({
        id: orderId,
        status: 'CONFIRMED',
        ticketEmailSentAt: null,
        event: { kind: 'TICKETED_ONLY' },
      });
      // Job 1 claims ticketEmailSentAt; Job 2 sees count=0
      localPrisma.order.updateMany
        .mockResolvedValueOnce({ count: 1 })
        .mockResolvedValueOnce({ count: 0 });

      const processor = new OrderMailProcessor(
        localPrisma,
        mockMail,
        mockTickPdf,
        mockInvoicePdf as any,
      );

      await processor.handleTicketConfirmation({ data: { orderId } } as any);
      await processor.handleTicketConfirmation({ data: { orderId } } as any);

      expect(mockMail.sendTicketedOrderConfirmation).toHaveBeenCalledTimes(1);
      expect(mockMail.sendTicketedOrderConfirmation).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'riya@example.com',
          ticketsPdfBuffer: pdfBuf,
          inlineQrs: [
            { cid: 'ticket-qr-a1', buffer: qr1 },
            { cid: 'ticket-qr-a2', buffer: qr2 },
          ],
        }),
      );
    });

    it('MailService.buildTicketedOrderEmailPayload embeds N CID QRs, PDF attachment, and admission notice', () => {
      const mailSvc = new MailService(mockConfig as any, {} as any);
      const built = mailSvc.buildTicketedOrderEmailPayload({
        to: 'riya@example.com',
        content: {
          eventTitle: 'Indie Fest',
          eventDate: 'Sat, 19 Dec 2026',
          startTime: '19:00',
          endTime: '23:00',
          venueName: 'Phoenix',
          city: 'Bengaluru',
          bookingId: 'MDAY-9999-8888',
          totalAmount: 1000,
          tierSummary: [{ name: 'Gold', quantity: 2, unitPrice: 500 }],
          tickets: [
            { fullName: 'Riya', ticketName: 'Gold', cid: 'qr-1' },
            { fullName: 'Riya', ticketName: 'Gold', cid: 'qr-2' },
          ],
        },
        inlineQrs: [
          { cid: 'qr-1', buffer: Buffer.from('img1') },
          { cid: 'qr-2', buffer: Buffer.from('img2') },
        ],
        ticketsPdfBuffer: Buffer.from('%PDF-1.4'),
      });

      expect(built.html).toContain('cid:qr-1');
      expect(built.html).toContain('cid:qr-2');
      expect(built.html).toContain('Each QR admits one person once; do not post it publicly.');
      expect(built.html).toContain('MDAY-9999-8888');
      expect(built.attachments).toHaveLength(3);
      expect(built.attachments.filter((a) => a.contentId)).toHaveLength(2);
      expect(built.attachments.some((a) => a.filename === 'tickets.pdf')).toBe(true);
    });

    it('escapeCsvCell neutralizes formula injection prefixes and quotes commas, quotes, and newlines', () => {
      expect(escapeCsvCell('=CMD("calc")')).toBe('"\'=CMD(""calc"")"');
      expect(escapeCsvCell('+SUM(A1:A2)')).toBe('"\'+SUM(A1:A2)"');
      expect(escapeCsvCell('-2+3')).toBe('"\'-2+3"');
      expect(escapeCsvCell('@SUM(1,2)')).toBe('"\'@SUM(1,2)"');
      expect(escapeCsvCell('\t=1+1')).toBe('"\'\t=1+1"');
      expect(escapeCsvCell('\r=1+1')).toBe('"\'\r=1+1"');
      expect(escapeCsvCell('Doe, "Jane"\nVIP')).toBe('"Doe, ""Jane""\nVIP"');
      expect(escapeCsvCell(250)).toBe('"250"');
    });
  });

  describe('Slice 3 Hardening: scope, ownership, and unrecognised orders', () => {
    it('handleCapturedPaymentWebhook is a harmless no-op for HOST_EVENT orders (CONFIRMED, PENDING_PAYMENT, CANCELLED)', async () => {
      for (const status of ['CONFIRMED', 'PENDING_PAYMENT', 'CANCELLED']) {
        prisma.order.findUnique.mockResolvedValueOnce({
          id: orderId,
          userId,
          eventId,
          status,
          cancellationReason: status === 'CANCELLED' ? 'PAYMENT_TIMEOUT' : null,
          totalAmount: 500,
          couponId: null,
          communityEligibilityId: null,
          event: { kind: 'HOST_EVENT', status: 'PUBLISHED', title: 'Host Meetup', hostProfile: { userId: 'host-u' } },
          items: [{ ticketId, quantity: 1 }],
        });

        const res = await service.handleCapturedPaymentWebhook('rzp_o_host', 'rzp_p_host');
        expect(res).toEqual({ outcome: 'ignored_host_event', orderId });
      }
      expect(prisma.order.update).not.toHaveBeenCalled();
      expect(prisma.order.updateMany).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(mockMailQueue.add).not.toHaveBeenCalled();
      expect(mockNotifications.create).not.toHaveBeenCalled();
    });

    it('handleCapturedPaymentWebhook logs a warning and returns not_found for unknown razorpayOrderId', async () => {
      prisma.order.findUnique.mockResolvedValue(null);
      const warnSpy = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);

      const res = await service.handleCapturedPaymentWebhook('rzp_missing_order', 'rzp_p1');
      expect(res).toEqual({ outcome: 'not_found' });
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('rzp_missing_order'));
      expect(prisma.order.update).not.toHaveBeenCalled();
      warnSpy.mockRestore();
    });

    it('enforces order ownership on cancelPendingOrder() and resendTicketEmail()', async () => {
      // Other user rejected on cancelPendingOrder
      prisma.order.findUnique.mockResolvedValueOnce({
        id: orderId,
        userId: 'other-owner',
        status: 'PENDING_PAYMENT',
        couponId: null,
        communityEligibilityId: null,
        items: [{ ticketId, quantity: 1 }],
      });
      await expect(service.cancelPendingOrder(orderId, userId)).rejects.toThrow(ForbiddenException);

      // Missing order rejected with 404 on cancelPendingOrder
      prisma.order.findUnique.mockResolvedValueOnce(null);
      await expect(service.cancelPendingOrder(orderId, userId)).rejects.toThrow(NotFoundException);

      // Other user rejected on resendTicketEmail
      prisma.order.findUnique.mockResolvedValueOnce({
        id: orderId,
        userId: 'other-owner',
        status: 'CONFIRMED',
        event: { kind: 'TICKETED_ONLY' },
        user: { email: 'owner@example.com' },
      });
      await expect(service.resendTicketEmail(orderId, userId)).rejects.toThrow(ForbiddenException);

      // Missing order rejected with 404 on resendTicketEmail
      prisma.order.findUnique.mockResolvedValueOnce(null);
      await expect(service.resendTicketEmail(orderId, userId)).rejects.toThrow(NotFoundException);
    });
  });

  describe('Concurrency, hold release, and buyer/community emails', () => {
    it('sorts items canonically by ticketId ASC before locking rows in createOrder()', async () => {
      prisma.user.findUnique.mockResolvedValue(buyer);
      prisma.event.findUnique.mockResolvedValue({
        id: eventId,
        kind: 'HOST_EVENT',
        status: 'PUBLISHED',
        eventDate: new Date(Date.now() + 86400_000),
        endDate: null,
        platformFeeWaived: true,
        hostProfile: { id: 'h-1', approvalStatus: 'APPROVED', subscriptions: [] },
      });
      prisma.eventTicket.findMany.mockResolvedValue([
        { id: 'ticket-z', eventId, name: 'VIP', price: '1000', isFree: false, totalCapacity: 50, soldCount: 0, maxPerPerson: null, saleStartDate: null, saleEndDate: null },
        { id: 'ticket-a', eventId, name: 'GA', price: '500', isFree: false, totalCapacity: 50, soldCount: 0, maxPerPerson: null, saleStartDate: null, saleEndDate: null },
      ]);
      prisma.order.findUnique.mockResolvedValue(null);
      prisma.order.create.mockImplementation(async ({ data }: any) => ({ id: orderId, ...data }));
      (prisma as any).$queryRaw = jest.fn().mockResolvedValue([]);

      await service.createOrder(userId, {
        eventId,
        items: [
          {
            ticketId: 'ticket-z',
            quantity: 1,
          },
          {
            ticketId: 'ticket-a',
            quantity: 1,
          },
        ],
      });

      const firstUpdateValues = prisma.$executeRaw.mock.calls[0].slice(1);
      const secondUpdateValues = prisma.$executeRaw.mock.calls[1].slice(1);
      // Canonical ascending order: ticket-a locked BEFORE ticket-z regardless of payload order
      expect(firstUpdateValues).toContain('ticket-a');
      expect(secondUpdateValues).toContain('ticket-z');
      expect((prisma as any).$queryRaw).toHaveBeenCalledTimes(2);
    });

    it('confirmOrder() handles duplicate confirmation idempotently without re-firing emails', async () => {
      prisma.order.findUnique.mockResolvedValue({
        id: orderId,
        userId,
        eventId,
        status: 'CONFIRMED',
        totalAmount: 500,
        couponId: null,
        communityEligibilityId: 'elig-uuid',
        cancellationReason: null,
        razorpayPaymentId: 'pay_same',
        event: { kind: 'TICKETED_ONLY', status: 'PUBLISHED', title: 'Concert', hostProfile: null },
        items: [{ ticketId, quantity: 1, ticket: { name: 'GA', saleStartDate: null, saleEndDate: null } }],
      });

      const res = await service.confirmOrder(orderId, userId, 'pay_same');
      expect(res).toEqual({ message: 'Order confirmed' });
      expect(prisma.order.updateMany).not.toHaveBeenCalled();
      expect(mockMailQueue.add).not.toHaveBeenCalled();
    });

    it('confirmOrder() throws LateCapacityExhaustedError when cancelled hold loses race on confirm', async () => {
      prisma.order.findUnique.mockResolvedValue({
        id: orderId,
        userId,
        eventId,
        status: 'CANCELLED',
        totalAmount: 800,
        couponId: null,
        communityEligibilityId: 'elig-uuid',
        cancellationReason: 'USER_CANCELLED_PENDING',
        razorpayPaymentId: null,
        event: { kind: 'TICKETED_ONLY', status: 'PUBLISHED', title: 'Concert', hostProfile: null },
        items: [{ ticketId, quantity: 2, ticket: { name: 'GA', saleStartDate: null, saleEndDate: null } }],
      });
      prisma.$executeRaw.mockResolvedValueOnce(0); // last seat already taken by another buyer

      await expect(service.confirmOrder(orderId, userId, 'pay_late')).rejects.toThrow(
        'Insufficient capacity for late payment confirmation',
      );
      expect(mockMailQueue.add).not.toHaveBeenCalled();
    });

    it('expirePendingOrders() skips sweep when another instance holds Redis lock', async () => {
      const busyRedis = {
        ...mockRedis,
        tryAcquireLock: jest.fn().mockResolvedValue({ status: 'busy' }),
        releaseLock: jest.fn(),
      };
      const module = await Test.createTestingModule({
        providers: [
          OrdersService,
          { provide: PrismaService, useValue: prisma },
          { provide: NotificationsService, useValue: mockNotifications },
          { provide: ConfigService, useValue: mockConfig },
          { provide: getQueueToken('mail'), useValue: mockMailQueue },
          { provide: AuditLogService, useValue: mockAuditLog },
          { provide: EventsVibeService, useValue: mockVibeService },
          { provide: CommunityMembersService, useValue: mockCommunityMembers },
          { provide: RedisService, useValue: busyRedis },
          { provide: RefundsService, useValue: mockRefunds },
          { provide: TicketPdfService, useValue: mockTicketPdf },
          { provide: InvoicePdfService, useValue: mockInvoicePdf },
        ],
      }).compile();

      const svc = module.get(OrdersService);
      await svc.expirePendingOrders();
      expect(prisma.order.findMany).not.toHaveBeenCalled();
    });

    it('OrderMailProcessor.handleCommunityTicketSale emails community organizer summary idempotently without payment receipts or QRs', async () => {
      const mockMail = {
        sendTicketConfirmation: jest.fn(),
        sendTicketedOrderConfirmation: jest.fn().mockResolvedValue(undefined),
        sendCommunityTicketSaleNotification: jest.fn().mockResolvedValue(undefined),
      } as unknown as MailService;
      const mockTickPdf = {
        loadCommunitySaleEmailData: jest.fn().mockResolvedValue({
          orderId,
          bookingId: 'MDAY-7777-8888',
          organizerEmail: 'community@alpha.org',
          organizerFirstName: 'Aarav',
          communityName: 'Alpha Runners',
          eventTitle: 'Sunday Run & Brunch',
          eventDate: 'Sun, 20 Dec 2026',
          startTime: '07:00',
          endTime: '11:00',
          venueName: 'Cubbon Park',
          city: 'Bengaluru',
          buyerName: 'Riya Sen',
          totalTicketsOrdered: 3,
          tierBreakdown: [
            { name: 'VIP', quantity: 2 },
            { name: 'Standard', quantity: 1 },
          ],
          couponCode: 'ALPHA10',
          communityAllocation: {
            maxTickets: 50,
            soldCount: 23,
            remaining: 27,
            tierCaps: [
              { ticketName: 'VIP', maxTickets: 15, soldCount: 8, remaining: 7 },
              { ticketName: 'Standard', maxTickets: 35, soldCount: 15, remaining: 20 },
            ],
          },
        }),
      } as unknown as TicketPdfService;

      const localPrisma = makePrisma();
      localPrisma.order.findUnique.mockResolvedValue({
        id: orderId,
        status: 'CONFIRMED',
        communityEligibilityId: 'elig-uuid',
        communityEmailSentAt: null,
        event: { kind: 'TICKETED_ONLY' },
      });
      localPrisma.order.updateMany
        .mockResolvedValueOnce({ count: 1 })
        .mockResolvedValueOnce({ count: 0 });

      const processor = new OrderMailProcessor(
        localPrisma,
        mockMail,
        mockTickPdf,
        mockInvoicePdf as any,
      );

      await processor.handleCommunityTicketSale({ data: { orderId } } as any);
      await processor.handleCommunityTicketSale({ data: { orderId } } as any);

      expect(mockMail.sendCommunityTicketSaleNotification).toHaveBeenCalledTimes(1);
      expect(mockMail.sendCommunityTicketSaleNotification).toHaveBeenCalledWith({
        to: 'community@alpha.org',
        content: expect.objectContaining({
          communityName: 'Alpha Runners',
          buyerName: 'Riya Sen',
          totalTicketsOrdered: 3,
          bookingId: 'MDAY-7777-8888',
          communityAllocation: expect.objectContaining({
            maxTickets: 50,
            soldCount: 23,
            remaining: 27,
            tierCaps: [
              { ticketName: 'VIP', maxTickets: 15, soldCount: 8, remaining: 7 },
              { ticketName: 'Standard', maxTickets: 35, soldCount: 15, remaining: 20 },
            ],
          }),
        }),
      });
    });

    it('MailService.buildTicketedOrderEmailPayload renders buyer payment receipt details & buildCommunityTicketSaleEmailPayload renders remaining counts without QRs', () => {
      const mailSvc = new MailService(mockConfig as any, {} as any);
      const buyerBuilt = mailSvc.buildTicketedOrderEmailPayload({
        to: 'buyer@example.com',
        content: {
          eventTitle: 'Indie Fest',
          eventDate: 'Sat, 19 Dec 2026',
          bookingId: 'MDAY-1234-5678',
          buyerName: 'Riya Sen',
          buyerEmail: 'buyer@example.com',
          subtotal: 1000,
          discountAmount: 100,
          couponCode: 'ALPHA10',
          platformFee: 50,
          taxAmount: 9,
          totalAmount: 959,
          razorpayPaymentId: 'pay_live_999',
          confirmedAt: '13 Dec 2026, 9:30 pm',
          tierSummary: [{ name: 'Gold', quantity: 2, unitPrice: 500 }],
          tickets: [{ fullName: 'Riya Sen', ticketName: 'Gold', cid: 'qr-1' }],
        },
        inlineQrs: [{ cid: 'qr-1', buffer: Buffer.from('img1') }],
      });

      expect(buyerBuilt.to).toBe('buyer@example.com');
      expect(buyerBuilt.subject).toContain('Payment & Ticket Confirmation');
      expect(buyerBuilt.html).toContain('pay_live_999');
      expect(buyerBuilt.html).toContain('buyer@example.com');
      expect(buyerBuilt.html).toContain('ALPHA10');
      expect(buyerBuilt.html).toContain('Base Fee (5%)');
      expect(buyerBuilt.html).toContain('GST on Base Fee (18%)');
      expect(buyerBuilt.html).toContain('959');

      const communityBuilt = mailSvc.buildCommunityTicketSaleEmailPayload({
        to: 'community@alpha.org',
        content: {
          communityName: 'Alpha Runners',
          eventTitle: 'Indie Fest',
          eventDate: 'Sat, 19 Dec 2026',
          bookingId: 'MDAY-1234-5678',
          buyerName: 'Riya Sen',
          totalTicketsOrdered: 2,
          tierBreakdown: [{ name: 'Gold', quantity: 2 }],
          couponCode: 'ALPHA10',
          communityAllocation: {
            maxTickets: 20,
            soldCount: 5,
            remaining: 15,
            tierCaps: [{ ticketName: 'Gold', maxTickets: 20, soldCount: 5, remaining: 15 }],
          },
        },
      });

      expect(communityBuilt.to).toBe('community@alpha.org');
      expect(communityBuilt.html).toContain('Riya Sen');
      expect(communityBuilt.html).toContain('5 / 20 sold');
      expect(communityBuilt.html).toContain('15 left');
      expect(communityBuilt.html).not.toContain('Event Tier');
      expect(communityBuilt.html).not.toContain('pay_live_999');
      expect(communityBuilt.html).not.toContain('cid:');
    });
  });
});
