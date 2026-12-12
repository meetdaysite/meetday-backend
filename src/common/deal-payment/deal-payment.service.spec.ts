import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import { createHmac } from 'crypto';
import { DealPaymentService } from './deal-payment.service';

describe('DealPaymentService', () => {
  const KEY_ID = 'rzp_test_123';
  const KEY_SECRET = 'secret_test_abc';

  let prisma: any;
  let storage: any;
  let config: any;
  let service: DealPaymentService;

  beforeEach(() => {
    prisma = {
      platformConfig: { findUnique: jest.fn().mockResolvedValue(null) },
    };
    storage = {
      uploadBuffer: jest.fn().mockResolvedValue(undefined),
      getPresignedDownloadUrl: jest.fn().mockResolvedValue('https://cdn.example.com/invoice.pdf'),
    };
    config = {
      get: jest.fn((key: string) => {
        if (key === 'razorpay.keyId') return KEY_ID;
        if (key === 'razorpay.keySecret') return KEY_SECRET;
        return undefined;
      }),
    };

    service = new DealPaymentService(prisma, storage, config);
  });

  it('rejects initiating payment when deal is not APPROVED', async () => {
    await expect(
      service.prepareRazorpayOrder({
        id: 'deal-1',
        status: 'PENDING_APPROVAL',
        paymentStatus: 'UNPAID',
        sponsorshipAmount: 10000,
        razorpayOrderId: null,
        totalAmount: null,
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('rejects initiating payment when deal is already PAID', async () => {
    await expect(
      service.prepareRazorpayOrder({
        id: 'deal-1',
        status: 'APPROVED',
        paymentStatus: 'PAID',
        sponsorshipAmount: 10000,
        razorpayOrderId: null,
        totalAmount: null,
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('reuses an existing Razorpay order when present', async () => {
    const res = await service.prepareRazorpayOrder({
      id: 'deal-1',
      status: 'APPROVED',
      paymentStatus: 'UNPAID',
      sponsorshipAmount: 10000,
      razorpayOrderId: 'order_existing',
      totalAmount: 12154,
    });

    expect(res.breakdownToPersist).toBeNull();
    expect(res.orderResponse).toEqual({
      razorpayOrderId: 'order_existing',
      amount: 1215400,
      currency: 'INR',
      keyId: KEY_ID,
    });
  });

  it('verifies a valid Razorpay HMAC signature and rejects an invalid one', () => {
    const orderId = 'order_123';
    const paymentId = 'pay_456';
    const validSig = createHmac('sha256', KEY_SECRET).update(`${orderId}|${paymentId}`).digest('hex');

    expect(() =>
      service.verifySignatureOrThrow(
        { id: 'deal-1', razorpayOrderId: orderId },
        { razorpayOrderId: orderId, razorpayPaymentId: paymentId, razorpaySignature: validSig },
      ),
    ).not.toThrow();

    expect(() =>
      service.verifySignatureOrThrow(
        { id: 'deal-1', razorpayOrderId: orderId },
        { razorpayOrderId: orderId, razorpayPaymentId: paymentId, razorpaySignature: 'bad_sig' },
      ),
    ).toThrow(UnauthorizedException);
  });
});
