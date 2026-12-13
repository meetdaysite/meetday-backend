import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  OnModuleInit,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, timingSafeEqual } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { OrdersService } from '../orders/orders.service';
import { InitiatePaymentDto } from './dto/initiate-payment.dto';
import { VerifyPaymentDto } from './dto/verify-payment.dto';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const Razorpay = require('razorpay');

@Injectable()
export class PaymentsService implements OnModuleInit {
  private readonly logger = new Logger(PaymentsService.name);
  private readonly razorpay: any;
  private readonly keyId: string;
  private readonly keySecret: string;

  constructor(
    private readonly configService: ConfigService,
    private readonly prisma: PrismaService,
    private readonly ordersService: OrdersService,
  ) {
    this.keyId = this.configService.get<string>('razorpay.keyId');
    this.keySecret = this.configService.get<string>('razorpay.keySecret');
    this.razorpay = new Razorpay({
      key_id: this.keyId,
      key_secret: this.keySecret,
    });
  }

  onModuleInit(): void {
    const secret = this.getPaymentWebhookSecret();
    if (!secret) {
      this.logger.warn(
        'Neither RAZORPAY_PAYMENT_WEBHOOK_SECRET nor RAZORPAY_WEBHOOK_SECRET is configured — POST /payments/webhook will reject all requests.',
      );
    }
  }

  private getPaymentWebhookSecret(): string | undefined {
    const dedicated = this.configService.get<string>('razorpay.paymentWebhookSecret')?.trim();
    if (dedicated) return dedicated;
    const legacy = this.configService.get<string>('razorpay.webhookSecret')?.trim();
    return legacy || undefined;
  }

  async initiatePayment(userId: string, dto: InitiatePaymentDto, userRoles?: string[]) {
    const order = await this.prisma.order.findUnique({
      where: { id: dto.orderId },
      select: {
        id: true,
        userId: true,
        status: true,
        totalAmount: true,
        razorpayOrderId: true,
        event: { select: { kind: true } },
      },
    });

    if (!order) throw new NotFoundException('Order not found');
    if (order.event?.kind && order.event.kind !== 'TICKETED_ONLY' && userRoles && !userRoles.includes('USER')) {
      throw new ForbiddenException('You do not have permission to access this resource.');
    }
    if (order.userId !== userId) throw new ForbiddenException('You do not own this order');
    if (order.status !== 'PENDING_PAYMENT')
      throw new BadRequestException(`Order is already ${order.status.toLowerCase().replace('_', ' ')}`);

    const amountInPaise = Math.round(Number(order.totalAmount) * 100);
    if (amountInPaise < 100)
      throw new BadRequestException('Order amount is below the minimum chargeable amount');

    if (order.razorpayOrderId) {
      return { razorpayOrderId: order.razorpayOrderId, amount: amountInPaise, currency: 'INR', keyId: this.keyId };
    }

    let razorpayOrder: any;
    try {
      razorpayOrder = await this.razorpay.orders.create({
        amount: amountInPaise,
        currency: 'INR',
        receipt: dto.orderId,
      });
    } catch (err: any) {
      const rzpError = err?.error ?? err;
      this.logger.error(
        `Razorpay order creation failed [${rzpError?.code ?? 'UNKNOWN'}]: ${rzpError?.description ?? err?.message}`,
      );
      if (err?.statusCode === 400) {
        throw new BadRequestException(rzpError?.description ?? 'Payment initiation failed');
      }
      throw new InternalServerErrorException('Payment gateway error. Please try again later.');
    }

    await this.prisma.order.update({
      where: { id: dto.orderId },
      data: { razorpayOrderId: razorpayOrder.id },
    });

    this.logger.log(`Razorpay order created: ${razorpayOrder.id} for internal order: ${dto.orderId}`);

    return { razorpayOrderId: razorpayOrder.id, amount: amountInPaise, currency: 'INR', keyId: this.keyId };
  }

  async verifyPayment(userId: string, dto: VerifyPaymentDto, userRoles?: string[]) {
    const expectedSignature = createHmac('sha256', this.keySecret)
      .update(`${dto.razorpayOrderId}|${dto.razorpayPaymentId}`)
      .digest('hex');

    if (expectedSignature !== dto.razorpaySignature) {
      this.logger.warn(`Signature mismatch for internal order ${dto.internalOrderId}`);
      throw new UnauthorizedException('Invalid payment signature');
    }

    const order = await this.prisma.order.findUnique({
      where: { id: dto.internalOrderId },
      select: {
        id: true,
        userId: true,
        razorpayOrderId: true,
        status: true,
        razorpayPaymentId: true,
        event: { select: { kind: true } },
      },
    });

    if (!order) throw new NotFoundException('Order not found');
    if (order.event?.kind && order.event.kind !== 'TICKETED_ONLY' && userRoles && !userRoles.includes('USER')) {
      throw new ForbiddenException('You do not have permission to access this resource.');
    }
    if (order.userId !== userId) throw new ForbiddenException('You do not own this order');
    if (order.razorpayOrderId !== dto.razorpayOrderId)
      throw new BadRequestException('Razorpay order ID does not match this order');

    if (order.status === 'CONFIRMED' && order.razorpayPaymentId === dto.razorpayPaymentId) {
      return { message: 'Order confirmed' };
    }

    return this.ordersService.confirmOrder(dto.internalOrderId, userId, dto.razorpayPaymentId);
  }

  verifyWebhookSignature(rawBody: Buffer | undefined, signature: string | undefined): void {
    const secret = this.getPaymentWebhookSecret();
    if (!secret || !signature || !rawBody) {
      throw new UnauthorizedException('Invalid Razorpay webhook signature');
    }
    const expected = createHmac('sha256', secret).update(rawBody).digest('hex');
    const expectedBuf = Buffer.from(expected, 'utf8');
    const signatureBuf = Buffer.from(signature.trim(), 'utf8');
    if (
      expectedBuf.length !== signatureBuf.length ||
      !timingSafeEqual(expectedBuf, signatureBuf)
    ) {
      throw new UnauthorizedException('Invalid Razorpay webhook signature');
    }
  }

  async handleRazorpayWebhook(rawBody: Buffer | undefined, signature: string | undefined) {
    this.verifyWebhookSignature(rawBody, signature);

    let payload: any;
    try {
      payload = JSON.parse(rawBody!.toString('utf8'));
    } catch {
      throw new BadRequestException('Invalid webhook JSON payload');
    }

    const eventType: string | undefined = payload?.event;
    if (eventType === 'payment.failed') {
      const entity = payload?.payload?.payment?.entity;
      this.logger.warn(
        `Razorpay webhook payment.failed: order_id=${entity?.order_id ?? 'unknown'} payment_id=${entity?.id ?? 'unknown'} reason=${entity?.error_description ?? 'unknown'}`,
      );
      return { status: 'ok', handled: 'payment.failed' };
    }

    if (eventType !== 'payment.captured') {
      this.logger.debug(`Ignoring unhandled Razorpay webhook event: ${eventType ?? 'unknown'}`);
      return { status: 'ok', ignored: true };
    }

    const entity = payload?.payload?.payment?.entity;
    const razorpayOrderId: string | undefined = entity?.order_id;
    const razorpayPaymentId: string | undefined = entity?.id;

    if (!razorpayOrderId || !razorpayPaymentId) {
      this.logger.warn('Razorpay webhook payment.captured missing order_id or payment id');
      return { status: 'ok' };
    }

    const outcome = await this.ordersService.handleCapturedPaymentWebhook(
      razorpayOrderId,
      razorpayPaymentId,
    );

    if (outcome.outcome === 'late_no_capacity') {
      const existingRefund = await this.prisma.refund.findFirst({
        where: {
          orderId: outcome.orderId,
          status: { in: ['PENDING', 'PROCESSING', 'COMPLETED'] },
        },
        select: { id: true },
      });
      if (existingRefund) {
        return { status: 'ok', outcome: 'already_refunded', orderId: outcome.orderId };
      }

      if (outcome.amountPaise > 0) {
        try {
          const rzpRefund = await this.razorpay.payments.refund(razorpayPaymentId, {
            amount: outcome.amountPaise,
            speed: 'optimum',
            notes: {
              reason: 'LATE_PAYMENT_CAPACITY_EXHAUSTED',
              orderId: outcome.orderId,
            },
          });
          await this.ordersService.recordLatePaymentRefund({
            orderId: outcome.orderId,
            userId: outcome.userId,
            razorpayPaymentId,
            amountPaise: outcome.amountPaise,
            eventTitle: outcome.eventTitle,
            razorpayRefundId: rzpRefund?.id ?? `refund_${razorpayPaymentId}`,
          });
        } catch (refundErr) {
          const errMsg = refundErr instanceof Error ? refundErr.message : 'Automatic refund failed';
          this.logger.error(
            `Failed automatic Razorpay refund for late order ${outcome.orderId}: ${errMsg}`,
          );
          await this.ordersService.recordLatePaymentRefund({
            orderId: outcome.orderId,
            userId: outcome.userId,
            razorpayPaymentId,
            amountPaise: outcome.amountPaise,
            eventTitle: outcome.eventTitle,
            failureReason: errMsg,
          });
        }
      }
    }

    return { status: 'ok', ...outcome };
  }
}
