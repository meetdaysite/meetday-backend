import { Test } from '@nestjs/testing';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  InternalServerErrorException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { createHmac } from 'crypto';
import { PaymentsService } from './payments.service';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../common/redis/redis.service';
import { LateCapacityExhaustedError, OrdersService } from '../orders/orders.service';
import { ConfigService } from '@nestjs/config';

// Mock Razorpay before it is imported
const mockRazorpayCreate = jest.fn();
const mockRazorpayRefund = jest.fn();
jest.mock('razorpay', () =>
  jest.fn().mockImplementation(() => ({
    orders: { create: mockRazorpayCreate },
    payments: { refund: mockRazorpayRefund },
  })),
);

// ── Helpers ──────────────────────────────────────────────────────────────────

function makePrisma() {
  return {
    order: {
      findUnique: jest.fn(),
      update: jest.fn(),
    },
    refund: {
      findFirst: jest.fn(),
    },
  } as any;
}

const KEY_ID = 'rzp_test_key';
const KEY_SECRET = 'rzp_test_secret';
const WEBHOOK_SECRET = 'rzp_webhook_secret';

const mockConfig = {
  get: jest.fn((key: string): string | undefined => {
    if (key === 'razorpay.keyId') return KEY_ID;
    if (key === 'razorpay.keySecret') return KEY_SECRET;
    if (key === 'razorpay.webhookSecret') return WEBHOOK_SECRET;
    return undefined;
  }),
};
const mockOrders = {
  confirmOrder: jest.fn(),
  handleCapturedPaymentWebhook: jest.fn(),
  recordLatePaymentRefund: jest.fn(),
  isHoldExpired: jest.fn().mockReturnValue(false),
  releaseExpiredPendingOrder: jest.fn().mockResolvedValue(true),
};
const mockRedis = {
  tryAcquireLock: jest.fn().mockResolvedValue({ status: 'acquired', token: 'lock-tok' }),
  releaseLock: jest.fn().mockResolvedValue(undefined),
};

// ── Fixtures ─────────────────────────────────────────────────────────────────

const userId = 'user-uuid';
const orderId = 'order-uuid';
const rzpOrderId = 'order_razorpay123';
const rzpPaymentId = 'pay_razorpay456';

function makeRzpSignature(rzpOId: string, rzpPId: string) {
  return createHmac('sha256', KEY_SECRET).update(`${rzpOId}|${rzpPId}`).digest('hex');
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('PaymentsService', () => {
  let service: PaymentsService;
  let prisma: ReturnType<typeof makePrisma>;

  beforeEach(async () => {
    prisma = makePrisma();
    jest.clearAllMocks();
    mockConfig.get.mockImplementation((key: string): string | undefined => {
      if (key === 'razorpay.keyId') return KEY_ID;
      if (key === 'razorpay.keySecret') return KEY_SECRET;
      if (key === 'razorpay.webhookSecret') return WEBHOOK_SECRET;
      return undefined;
    });

    const module = await Test.createTestingModule({
      providers: [
        PaymentsService,
        { provide: PrismaService, useValue: prisma },
        { provide: ConfigService, useValue: mockConfig },
        { provide: OrdersService, useValue: mockOrders },
        { provide: RedisService, useValue: mockRedis },
      ],
    }).compile();

    mockOrders.isHoldExpired.mockReturnValue(false);
    mockRedis.tryAcquireLock.mockResolvedValue({ status: 'acquired', token: 'lock-tok' });

    service = module.get(PaymentsService);
  });

  // ── initiatePayment ──────────────────────────────────────────────────────

  describe('initiatePayment', () => {
    const dto = { orderId };

    it('throws NotFoundException when order does not exist', async () => {
      prisma.order.findUnique.mockResolvedValue(null);
      await expect(service.initiatePayment(userId, dto)).rejects.toThrow(NotFoundException);
    });

    it('throws ForbiddenException when user does not own the order', async () => {
      prisma.order.findUnique.mockResolvedValue({ id: orderId, userId: 'other-user', status: 'PENDING_PAYMENT', totalAmount: '500', razorpayOrderId: null });
      await expect(service.initiatePayment(userId, dto)).rejects.toThrow(ForbiddenException);
    });

    it('throws BadRequestException when order is not PENDING_PAYMENT', async () => {
      prisma.order.findUnique.mockResolvedValue({ id: orderId, userId, status: 'CONFIRMED', totalAmount: '500', razorpayOrderId: null });
      await expect(service.initiatePayment(userId, dto)).rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException when amount is below minimum paise', async () => {
      prisma.order.findUnique.mockResolvedValue({ id: orderId, userId, status: 'PENDING_PAYMENT', totalAmount: '0.50', razorpayOrderId: null });
      await expect(service.initiatePayment(userId, dto)).rejects.toThrow(BadRequestException);
    });

    it('returns existing razorpayOrderId without calling Razorpay again', async () => {
      prisma.order.findUnique.mockResolvedValue({ id: orderId, userId, status: 'PENDING_PAYMENT', totalAmount: '500', razorpayOrderId: rzpOrderId });
      const result = await service.initiatePayment(userId, dto);
      expect(mockRazorpayCreate).not.toHaveBeenCalled();
      expect(result.razorpayOrderId).toBe(rzpOrderId);
      expect(result.amount).toBe(50000);
    });

    it('creates Razorpay order and persists ID on success', async () => {
      prisma.order.findUnique.mockResolvedValue({ id: orderId, userId, status: 'PENDING_PAYMENT', totalAmount: '500', razorpayOrderId: null });
      mockRazorpayCreate.mockResolvedValue({ id: 'order_new123' });
      prisma.order.update.mockResolvedValue({});

      const result = await service.initiatePayment(userId, dto);

      expect(mockRazorpayCreate).toHaveBeenCalledWith({ amount: 50000, currency: 'INR', receipt: orderId });
      expect(prisma.order.update).toHaveBeenCalledWith({ where: { id: orderId }, data: { razorpayOrderId: 'order_new123' } });
      expect(result.razorpayOrderId).toBe('order_new123');
      expect(result.keyId).toBe(KEY_ID);
    });

    it('throws BadRequestException when Razorpay returns 400', async () => {
      prisma.order.findUnique.mockResolvedValue({ id: orderId, userId, status: 'PENDING_PAYMENT', totalAmount: '500', razorpayOrderId: null });
      const err: any = new Error('bad request');
      err.statusCode = 400;
      err.error = { description: 'Invalid amount' };
      mockRazorpayCreate.mockRejectedValue(err);

      await expect(service.initiatePayment(userId, dto)).rejects.toThrow(BadRequestException);
    });

    it('throws InternalServerErrorException on Razorpay 5xx', async () => {
      prisma.order.findUnique.mockResolvedValue({ id: orderId, userId, status: 'PENDING_PAYMENT', totalAmount: '500', razorpayOrderId: null });
      mockRazorpayCreate.mockRejectedValue(new Error('gateway timeout'));

      await expect(service.initiatePayment(userId, dto)).rejects.toThrow(InternalServerErrorException);
    });
  });

  // ── verifyPayment ────────────────────────────────────────────────────────

  describe('verifyPayment', () => {
    const dto = {
      razorpayOrderId: rzpOrderId,
      razorpayPaymentId: rzpPaymentId,
      razorpaySignature: makeRzpSignature(rzpOrderId, rzpPaymentId),
      internalOrderId: orderId,
    };

    it('throws UnauthorizedException on signature mismatch', async () => {
      const badDto = { ...dto, razorpaySignature: 'bad_sig' };
      await expect(service.verifyPayment(userId, badDto)).rejects.toThrow(UnauthorizedException);
    });

    it('throws NotFoundException when order does not exist', async () => {
      prisma.order.findUnique.mockResolvedValue(null);
      await expect(service.verifyPayment(userId, dto)).rejects.toThrow(NotFoundException);
    });

    it('throws ForbiddenException when user does not own the order', async () => {
      prisma.order.findUnique.mockResolvedValue({ id: orderId, userId: 'other-user', razorpayOrderId: rzpOrderId });
      await expect(service.verifyPayment(userId, dto)).rejects.toThrow(ForbiddenException);
    });

    it('throws BadRequestException when razorpayOrderId does not match', async () => {
      prisma.order.findUnique.mockResolvedValue({ id: orderId, userId, razorpayOrderId: 'order_different' });
      await expect(service.verifyPayment(userId, dto)).rejects.toThrow(BadRequestException);
    });

    it('delegates to ordersService.confirmOrder on valid payment', async () => {
      prisma.order.findUnique.mockResolvedValue({ id: orderId, userId, razorpayOrderId: rzpOrderId });
      mockOrders.confirmOrder.mockResolvedValue({ id: orderId, status: 'CONFIRMED' });

      const result = await service.verifyPayment(userId, dto);

      expect(mockOrders.confirmOrder).toHaveBeenCalledWith(orderId, userId, rzpPaymentId);
      expect(result).toMatchObject({ status: 'CONFIRMED' });
    });

    it('is idempotent when webhook already confirmed the order with the same razorpayPaymentId', async () => {
      prisma.order.findUnique.mockResolvedValue({
        id: orderId,
        userId,
        razorpayOrderId: rzpOrderId,
        status: 'CONFIRMED',
        razorpayPaymentId: rzpPaymentId,
      });

      const result = await service.verifyPayment(userId, dto);
      expect(result).toEqual({ message: 'Order confirmed' });
      expect(mockOrders.confirmOrder).not.toHaveBeenCalled();
    });
  });

  // ── handleRazorpayWebhook ────────────────────────────────────────────────

  describe('handleRazorpayWebhook', () => {
    const capturedBody = Buffer.from(
      JSON.stringify({
        event: 'payment.captured',
        payload: {
          payment: {
            entity: {
              id: rzpPaymentId,
              order_id: rzpOrderId,
            },
          },
        },
      }),
    );

    const signWebhook = (raw: Buffer) =>
      createHmac('sha256', WEBHOOK_SECRET).update(raw).digest('hex');

    it('rejects missing or invalid X-Razorpay-Signature', async () => {
      await expect(service.handleRazorpayWebhook(capturedBody, undefined)).rejects.toThrow(
        UnauthorizedException,
      );
      await expect(service.handleRazorpayWebhook(capturedBody, 'deadbeef')).rejects.toThrow(
        UnauthorizedException,
      );
      expect(mockOrders.handleCapturedPaymentWebhook).not.toHaveBeenCalled();
    });

    it('handles payment.failed as a verified no-op without mutating order state', async () => {
      const failedBody = Buffer.from(
        JSON.stringify({
          event: 'payment.failed',
          payload: {
            payment: {
              entity: { id: rzpPaymentId, order_id: rzpOrderId, error_description: 'Bank declined' },
            },
          },
        }),
      );

      const res = await service.handleRazorpayWebhook(failedBody, signWebhook(failedBody));
      expect(res).toEqual({ status: 'ok', handled: 'payment.failed' });
      expect(mockOrders.handleCapturedPaymentWebhook).not.toHaveBeenCalled();
    });

    it('confirms idempotently via OrdersService.handleCapturedPaymentWebhook on valid payment.captured', async () => {
      mockOrders.handleCapturedPaymentWebhook.mockResolvedValue({
        outcome: 'confirmed',
        orderId,
      });

      const res = await service.handleRazorpayWebhook(capturedBody, signWebhook(capturedBody));
      expect(res).toEqual({ status: 'ok', outcome: 'confirmed', orderId });
      expect(mockOrders.handleCapturedPaymentWebhook).toHaveBeenCalledWith(rzpOrderId, rzpPaymentId);
    });

    it('triggers automatic Razorpay refund and records it when late payment has no remaining capacity', async () => {
      mockOrders.handleCapturedPaymentWebhook.mockResolvedValue({
        outcome: 'late_no_capacity',
        orderId,
        userId,
        amountPaise: 50000,
        eventTitle: 'Concert',
      });
      prisma.refund.findFirst.mockResolvedValue(null);
      mockRazorpayRefund.mockResolvedValue({ id: 'rfnd_auto123' });

      const res = await service.handleRazorpayWebhook(capturedBody, signWebhook(capturedBody));
      expect(mockRazorpayRefund).toHaveBeenCalledWith(rzpPaymentId, {
        amount: 50000,
        speed: 'optimum',
        notes: { reason: 'LATE_PAYMENT_CAPACITY_EXHAUSTED', orderId },
      });
      expect(mockOrders.recordLatePaymentRefund).toHaveBeenCalledWith({
        orderId,
        userId,
        razorpayPaymentId: rzpPaymentId,
        amountPaise: 50000,
        eventTitle: 'Concert',
        razorpayRefundId: 'rfnd_auto123',
      });
      expect(res).toMatchObject({ status: 'ok', outcome: 'late_no_capacity', orderId });
    });

    it('uses dedicated RAZORPAY_PAYMENT_WEBHOOK_SECRET when set and rejects legacy secret signatures', async () => {
      const dedicatedSecret = 'dedicated_payment_wh_secret';
      mockConfig.get.mockImplementation((key: string) => {
        if (key === 'razorpay.keyId') return KEY_ID;
        if (key === 'razorpay.keySecret') return KEY_SECRET;
        if (key === 'razorpay.paymentWebhookSecret') return dedicatedSecret;
        if (key === 'razorpay.webhookSecret') return WEBHOOK_SECRET;
        return undefined;
      });
      mockOrders.handleCapturedPaymentWebhook.mockResolvedValue({ outcome: 'confirmed', orderId });

      // Signed with legacy WEBHOOK_SECRET should fail when dedicated secret is configured
      await expect(service.handleRazorpayWebhook(capturedBody, signWebhook(capturedBody))).rejects.toThrow(
        UnauthorizedException,
      );

      // Signed with dedicatedSecret succeeds
      const dedicatedSig = createHmac('sha256', dedicatedSecret).update(capturedBody).digest('hex');
      const res = await service.handleRazorpayWebhook(capturedBody, dedicatedSig);
      expect(res).toEqual({ status: 'ok', outcome: 'confirmed', orderId });
    });

    it('falls back to RAZORPAY_WEBHOOK_SECRET when RAZORPAY_PAYMENT_WEBHOOK_SECRET is unset', async () => {
      mockConfig.get.mockImplementation((key: string) => {
        if (key === 'razorpay.keyId') return KEY_ID;
        if (key === 'razorpay.keySecret') return KEY_SECRET;
        if (key === 'razorpay.paymentWebhookSecret') return undefined;
        if (key === 'razorpay.webhookSecret') return WEBHOOK_SECRET;
        return undefined;
      });
      mockOrders.handleCapturedPaymentWebhook.mockResolvedValue({ outcome: 'confirmed', orderId });

      const res = await service.handleRazorpayWebhook(capturedBody, signWebhook(capturedBody));
      expect(res).toEqual({ status: 'ok', outcome: 'confirmed', orderId });
    });

    it('logs one startup warning without crashing and rejects every call when neither webhook secret is set', async () => {
      mockConfig.get.mockImplementation((key: string) => {
        if (key === 'razorpay.keyId') return KEY_ID;
        if (key === 'razorpay.keySecret') return KEY_SECRET;
        return undefined;
      });
      const warnSpy = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);

      expect(() => service.onModuleInit()).not.toThrow();
      expect(warnSpy).toHaveBeenCalledTimes(1);

      await expect(service.handleRazorpayWebhook(capturedBody, signWebhook(capturedBody))).rejects.toThrow(
        UnauthorizedException,
      );
      await expect(service.handleRazorpayWebhook(capturedBody, '')).rejects.toThrow(
        UnauthorizedException,
      );
      warnSpy.mockRestore();
    });

    it('returns 200-ready ok response with no side effects for unrecognized orders', async () => {
      mockConfig.get.mockImplementation((key: string) => {
        if (key === 'razorpay.keyId') return KEY_ID;
        if (key === 'razorpay.keySecret') return KEY_SECRET;
        if (key === 'razorpay.webhookSecret') return WEBHOOK_SECRET;
        return undefined;
      });
      mockOrders.handleCapturedPaymentWebhook.mockResolvedValue({ outcome: 'not_found' });

      const res = await service.handleRazorpayWebhook(capturedBody, signWebhook(capturedBody));
      expect(res).toEqual({ status: 'ok', outcome: 'not_found' });
      expect(mockRazorpayRefund).not.toHaveBeenCalled();
      expect(mockOrders.recordLatePaymentRefund).not.toHaveBeenCalled();
    });
  });

  describe('Role scope: TICKETED_ONLY vs HOST_EVENT', () => {
    it('allows non-USER roles on TICKETED_ONLY orders in initiatePayment and verifyPayment', async () => {
      prisma.order.findUnique.mockResolvedValue({
        id: orderId,
        userId,
        status: 'PENDING_PAYMENT',
        totalAmount: '500',
        razorpayOrderId: rzpOrderId,
        event: { kind: 'TICKETED_ONLY' },
      });

      const initRes = await service.initiatePayment(userId, { orderId }, ['SUPER_ADMIN']);
      expect(initRes.razorpayOrderId).toBe(rzpOrderId);

      prisma.order.findUnique.mockResolvedValue({
        id: orderId,
        userId,
        razorpayOrderId: rzpOrderId,
        status: 'PENDING_PAYMENT',
        razorpayPaymentId: null,
        event: { kind: 'TICKETED_ONLY' },
      });
      mockOrders.confirmOrder.mockResolvedValue({ message: 'Order confirmed' });

      const verifyRes = await service.verifyPayment(
        userId,
        {
          razorpayOrderId: rzpOrderId,
          razorpayPaymentId: rzpPaymentId,
          razorpaySignature: makeRzpSignature(rzpOrderId, rzpPaymentId),
          internalOrderId: orderId,
        },
        ['HOST'],
      );
      expect(verifyRes).toEqual({ message: 'Order confirmed' });
    });

    it('rejects non-USER roles on HOST_EVENT orders in initiatePayment and verifyPayment while allowing USER', async () => {
      prisma.order.findUnique.mockResolvedValue({
        id: orderId,
        userId,
        status: 'PENDING_PAYMENT',
        totalAmount: '500',
        razorpayOrderId: rzpOrderId,
        event: { kind: 'HOST_EVENT' },
      });

      await expect(service.initiatePayment(userId, { orderId }, ['HOST'])).rejects.toThrow(
        ForbiddenException,
      );

      prisma.order.findUnique.mockResolvedValue({
        id: orderId,
        userId,
        razorpayOrderId: rzpOrderId,
        status: 'PENDING_PAYMENT',
        razorpayPaymentId: null,
        event: { kind: 'HOST_EVENT' },
      });

      await expect(
        service.verifyPayment(
          userId,
          {
            razorpayOrderId: rzpOrderId,
            razorpayPaymentId: rzpPaymentId,
            razorpaySignature: makeRzpSignature(rzpOrderId, rzpPaymentId),
            internalOrderId: orderId,
          },
          ['SUPER_ADMIN'],
        ),
      ).rejects.toThrow(ForbiddenException);

      // Standard USER role succeeds for HOST_EVENT
      const initOk = await service.initiatePayment(userId, { orderId }, ['USER']);
      expect(initOk.razorpayOrderId).toBe(rzpOrderId);
    });
  });

  describe('Prefill, hold expiry, and late verify race auto-refund', () => {
    it('returns server-authoritative prefill and attaches notes when creating Razorpay order', async () => {
      prisma.order.findUnique.mockResolvedValue({
        id: orderId,
        userId,
        eventId: 'ev-1',
        bookingId: 'MDAY-1111-2222',
        status: 'PENDING_PAYMENT',
        totalAmount: '750',
        buyerPhone: '+91 9876543210',
        razorpayOrderId: null,
        createdAt: new Date(),
        user: { email: 'buyer@meetday.app', firstName: 'Riya', lastName: 'Sen', phone: null },
        event: { kind: 'TICKETED_ONLY', title: 'Community Fest' },
        items: [{ attendees: [{ fullName: 'Riya Buyer' }] }],
      });
      mockRazorpayCreate.mockResolvedValue({ id: 'order_prefill_1' });
      prisma.order.update.mockResolvedValue({});

      const result = await service.initiatePayment(userId, { orderId });

      expect(mockRazorpayCreate).toHaveBeenCalledWith({
        amount: 75000,
        currency: 'INR',
        receipt: orderId,
        notes: {
          bookingId: 'MDAY-1111-2222',
          eventId: 'ev-1',
          buyerEmail: 'buyer@meetday.app',
        },
      });
      expect(result.prefill).toEqual({
        name: 'Riya Buyer',
        email: 'buyer@meetday.app',
        contact: '+91 9876543210',
      });
    });

    it('releases and rejects an already-expired PENDING_PAYMENT hold inside initiatePayment()', async () => {
      prisma.order.findUnique.mockResolvedValue({
        id: orderId,
        userId,
        status: 'PENDING_PAYMENT',
        totalAmount: '500',
        razorpayOrderId: null,
        createdAt: new Date(Date.now() - 20 * 60_000),
        event: { kind: 'TICKETED_ONLY' },
      });
      mockOrders.isHoldExpired.mockReturnValue(true);

      await expect(service.initiatePayment(userId, { orderId })).rejects.toThrow(BadRequestException);
      expect(mockOrders.releaseExpiredPendingOrder).toHaveBeenCalledWith(orderId);
      expect(mockRazorpayCreate).not.toHaveBeenCalled();
    });

    it('auto-refunds and throws ConflictException when verifyPayment hits LateCapacityExhaustedError', async () => {
      prisma.order.findUnique.mockResolvedValue({
        id: orderId,
        userId,
        razorpayOrderId: rzpOrderId,
        status: 'CANCELLED',
        razorpayPaymentId: null,
        event: { kind: 'TICKETED_ONLY' },
      });
      mockOrders.confirmOrder.mockRejectedValue(
        new LateCapacityExhaustedError({
          orderId,
          userId,
          amountPaise: 50000,
          eventTitle: 'Concert',
        }),
      );
      prisma.refund.findFirst.mockResolvedValue(null);
      mockRazorpayRefund.mockResolvedValue({ id: 'rfnd_sync_race' });

      await expect(
        service.verifyPayment(userId, {
          razorpayOrderId: rzpOrderId,
          razorpayPaymentId: rzpPaymentId,
          razorpaySignature: makeRzpSignature(rzpOrderId, rzpPaymentId),
          internalOrderId: orderId,
        }),
      ).rejects.toThrow(ConflictException);

      expect(mockRazorpayRefund).toHaveBeenCalledWith(rzpPaymentId, {
        amount: 50000,
        speed: 'optimum',
        notes: { reason: 'LATE_PAYMENT_CAPACITY_EXHAUSTED', orderId },
      });
      expect(mockOrders.recordLatePaymentRefund).toHaveBeenCalledWith({
        orderId,
        userId,
        razorpayPaymentId: rzpPaymentId,
        amountPaise: 50000,
        eventTitle: 'Concert',
        razorpayRefundId: 'rfnd_sync_race',
      });
      expect(mockRedis.releaseLock).toHaveBeenCalledWith(`late_refund:${rzpPaymentId}`, 'lock-tok');
    });
  });
});
