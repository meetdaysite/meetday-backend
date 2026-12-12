import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { StorageService } from '../storage/storage.service';
import {
  computeDealPaymentBreakdown as computeDealPaymentBreakdownUtil,
  DEFAULT_SPONSORSHIP_GST_RATE,
} from '../utils/sponsorship-deal-payment.util';
import { escapeHtml, renderHtmlToPdf } from '../../modules/orders/pdf-render.util';
import { MEETDAY_LOGO_DATA_URI } from '../assets/meetday-logo.base64';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const Razorpay = require('razorpay');

export const DEAL_PAYMENT_DUE_DAYS = 3;

function money(value: unknown): string {
  return Number(value).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export interface DealInvoiceInput {
  storageKeyPrefix: string;
  dealId: string;
  brandName: string;
  partnerLabel: string;
  partnerName: string;
  projectName: string;
  sponsorshipAmount: unknown;
  transactionFeeAmount: unknown;
  taxAmount: unknown;
  totalAmount: unknown;
  paidAt: Date;
  paymentMode: string | null;
  razorpayPaymentId: string | null;
}

@Injectable()
export class DealPaymentService {
  private readonly logger = new Logger(DealPaymentService.name);
  private readonly razorpay: any;
  private readonly razorpayKeyId: string;
  private readonly razorpayKeySecret: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly storageService: StorageService,
    private readonly configService: ConfigService,
  ) {
    this.razorpayKeyId = this.configService.get<string>('razorpay.keyId');
    this.razorpayKeySecret = this.configService.get<string>('razorpay.keySecret');
    this.razorpay = new Razorpay({ key_id: this.razorpayKeyId, key_secret: this.razorpayKeySecret });
  }

  computePaymentExpiresAt(days = DEAL_PAYMENT_DUE_DAYS): Date {
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + days);
    return expiresAt;
  }

  async getGstRate(): Promise<number> {
    const config = await this.prisma.platformConfig.findUnique({ where: { key: 'gst_rate' } });
    return config ? parseFloat(config.value) : DEFAULT_SPONSORSHIP_GST_RATE;
  }

  async computeBreakdown(sponsorshipAmount: number) {
    const gstRate = await this.getGstRate();
    return computeDealPaymentBreakdownUtil(sponsorshipAmount, gstRate);
  }

  async prepareRazorpayOrder(deal: {
    id: string;
    status: string;
    paymentStatus: string;
    sponsorshipAmount: unknown;
    razorpayOrderId: string | null;
    totalAmount: unknown;
  }) {
    if (deal.status !== 'APPROVED') throw new BadRequestException('The deal must be locked before it can be paid for');
    if (deal.paymentStatus === 'PAID') throw new BadRequestException('This deal has already been paid for');

    if (deal.razorpayOrderId && deal.totalAmount) {
      const amountInPaise = Math.round(Number(deal.totalAmount) * 100);
      return {
        orderResponse: {
          razorpayOrderId: deal.razorpayOrderId,
          amount: amountInPaise,
          currency: 'INR',
          keyId: this.razorpayKeyId,
        },
        breakdownToPersist: null as null | {
          razorpayOrderId: string;
          platformFeeAmount: number | null;
          transactionFeeAmount: number;
          taxAmount: number;
          totalAmount: number;
        },
      };
    }

    const { platformFeeAmount, transactionFeeAmount, taxAmount, totalAmount } = await this.computeBreakdown(
      Number(deal.sponsorshipAmount),
    );
    const amountInPaise = Math.round(totalAmount * 100);
    if (amountInPaise < 100) throw new BadRequestException('Deal amount is below the minimum chargeable amount');

    let razorpayOrder: any;
    try {
      razorpayOrder = await this.razorpay.orders.create({
        amount: amountInPaise,
        currency: 'INR',
        receipt: deal.id,
      });
    } catch (err: any) {
      const rzpError = err?.error ?? err;
      this.logger.error(`Razorpay order creation failed [${rzpError?.code ?? 'UNKNOWN'}]: ${rzpError?.description ?? err?.message}`);
      if (err?.statusCode === 400) throw new BadRequestException(rzpError?.description ?? 'Payment initiation failed');
      throw new InternalServerErrorException('Payment gateway error. Please try again later.');
    }

    this.logger.log(`Razorpay order created: ${razorpayOrder.id} for deal: ${deal.id}`);

    return {
      orderResponse: {
        razorpayOrderId: razorpayOrder.id,
        amount: amountInPaise,
        currency: 'INR',
        keyId: this.razorpayKeyId,
      },
      breakdownToPersist: {
        razorpayOrderId: razorpayOrder.id,
        platformFeeAmount,
        transactionFeeAmount,
        taxAmount,
        totalAmount,
      },
    };
  }

  verifySignatureOrThrow(
    deal: { id: string; razorpayOrderId: string | null },
    dto: { razorpayOrderId: string; razorpayPaymentId: string; razorpaySignature: string },
  ) {
    if (deal.razorpayOrderId !== dto.razorpayOrderId) {
      throw new BadRequestException('Razorpay order ID does not match this deal');
    }

    const expectedSignature = createHmac('sha256', this.razorpayKeySecret)
      .update(`${dto.razorpayOrderId}|${dto.razorpayPaymentId}`)
      .digest('hex');
    if (expectedSignature !== dto.razorpaySignature) {
      this.logger.warn(`Signature mismatch for deal ${deal.id}`);
      throw new UnauthorizedException('Invalid payment signature');
    }
  }

  async renderAndUploadInvoicePdf(input: DealInvoiceInput): Promise<string> {
    const paymentDate = input.paidAt.toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric' });
    const legalName = this.configService.get<string>('company.legalName') ?? 'Meetday Global Pvt. Ltd';
    const gstin = this.configService.get<string>('company.gstin') ?? '';
    const address = this.configService.get<string>('company.address') ?? '';
    const isOffline = input.paymentMode === 'OFFLINE';
    const transactionFeeLabel = isOffline ? 'Transaction Fee' : 'Transaction Fee (3%)';

    const html = `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8" /><style>
  body { font-family: Arial, Helvetica, sans-serif; color: #111; padding: 32px; font-size: 13px; }
  .header { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid #111; padding-bottom: 16px; margin-bottom: 24px; }
  .logo { height: 36px; }
  h1 { font-size: 18px; margin: 0 0 4px; }
  table { width: 100%; border-collapse: collapse; margin-top: 16px; }
  td { padding: 6px 0; }
  .label { color: #666; }
  .value { text-align: right; font-weight: bold; }
  .total-row td { border-top: 2px solid #111; padding-top: 10px; font-size: 15px; }
</style></head>
<body>
  <div class="header">
    <div><img class="logo" src="${MEETDAY_LOGO_DATA_URI}" alt="Meetday" /></div>
    <div style="text-align:right">
      <h1>Payment Receipt</h1>
      <div>${escapeHtml(legalName)}</div>
      ${gstin ? `<div>GSTIN: ${escapeHtml(gstin)}</div>` : ''}
      ${address ? `<div>${escapeHtml(address)}</div>` : ''}
    </div>
  </div>

  <table>
    <tr><td class="label">Brand</td><td class="value">${escapeHtml(input.brandName)}</td></tr>
    <tr><td class="label">${escapeHtml(input.partnerLabel)}</td><td class="value">${escapeHtml(input.partnerName)}</td></tr>
    <tr><td class="label">Proposal / Project</td><td class="value">${escapeHtml(input.projectName)}</td></tr>
    <tr><td class="label">Payment Date</td><td class="value">${escapeHtml(paymentDate)}</td></tr>
    <tr><td class="label">Payment Mode</td><td class="value">${isOffline ? 'Offline' : 'Online'}</td></tr>
    ${input.razorpayPaymentId ? `<tr><td class="label">Payment Reference</td><td class="value">${escapeHtml(input.razorpayPaymentId)}</td></tr>` : ''}
  </table>

  <table>
    <tr><td class="label">Sponsorship Amount</td><td class="value">₹${money(input.sponsorshipAmount)}</td></tr>
    <tr><td class="label">${transactionFeeLabel}</td><td class="value">₹${money(input.transactionFeeAmount ?? 0)}</td></tr>
    <tr><td class="label">GST</td><td class="value">₹${money(input.taxAmount ?? 0)}</td></tr>
    <tr class="total-row"><td>Total Paid</td><td class="value">₹${money(input.totalAmount ?? input.sponsorshipAmount)}</td></tr>
  </table>
</body>
</html>`;

    const buffer = await renderHtmlToPdf(html, { width: '595px', height: '842px' });
    const key = `${input.storageKeyPrefix}/${input.dealId}/invoice.pdf`;
    await this.storageService.uploadBuffer(key, buffer, 'application/pdf');
    return key;
  }

  getPresignedInvoiceUrl(key: string): Promise<string> {
    return this.storageService.getPresignedDownloadUrl(key);
  }
}
