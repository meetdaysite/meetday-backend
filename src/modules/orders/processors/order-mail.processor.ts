import { Process, Processor } from '@nestjs/bull';
import { Logger } from '@nestjs/common';
import { Job } from 'bull';
import { PrismaService } from '../../../prisma/prisma.service';
import { MailService } from '../../../common/mail/mail.service';
import { TicketPdfService } from '../ticket-pdf.service';
import { InvoicePdfService } from '../invoice-pdf.service';

@Processor('mail')
export class OrderMailProcessor {
  private readonly logger = new Logger(OrderMailProcessor.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly mailService: MailService,
    private readonly ticketPdfService: TicketPdfService,
    private readonly invoicePdfService: InvoicePdfService,
  ) {}

  @Process('ticket-confirmation')
  async handleTicketConfirmation(job: Job<{ orderId: string; resend?: boolean }>) {
    const { orderId, resend = false } = job.data;

    const orderMeta = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        status: true,
        ticketEmailSentAt: true,
        event: { select: { kind: true } },
      },
    });

    if (!orderMeta) {
      this.logger.warn(`ticket-confirmation job: order ${orderId} not found`);
      return;
    }

    if (orderMeta.event.kind === 'TICKETED_ONLY') {
      if (orderMeta.status !== 'CONFIRMED' && orderMeta.status !== 'PARTIALLY_REFUNDED') {
        this.logger.warn(
          `Skipping ticket-confirmation email for ${orderId}: status is ${orderMeta.status}`,
        );
        return;
      }

      let claimed = false;
      if (!resend) {
        const res = await this.prisma.order.updateMany({
          where: { id: orderId, ticketEmailSentAt: null },
          data: { ticketEmailSentAt: new Date() },
        });
        if (res.count === 0) {
          this.logger.log(`Confirmation email already sent for order ${orderId} — skipping`);
          return;
        }
        claimed = true;
      }

      try {
        const ticketedData = await this.ticketPdfService.loadTicketedEmailData(orderId);
        if (!ticketedData.buyerEmail) {
          this.logger.warn(`No verified email on order ${orderId}; cannot send QR tickets`);
          if (claimed) {
            await this.prisma.order.update({
              where: { id: orderId },
              data: { ticketEmailSentAt: null },
            });
          }
          return;
        }

        let ticketsPdfBuffer: Buffer | undefined;
        try {
          const persisted = await this.ticketPdfService.persistForOrder(orderId);
          ticketsPdfBuffer = persisted.buffer;
        } catch (pdfPersistErr) {
          this.logger.warn(
            `GCS ticket PDF persist skipped/failed for order ${orderId}, generating buffer directly: ${(pdfPersistErr as Error).message}`,
          );
          ticketsPdfBuffer = await this.ticketPdfService.generateForOrder(orderId);
        }

        await this.mailService.sendTicketedOrderConfirmation({
          to: ticketedData.buyerEmail,
          content: {
            eventTitle: ticketedData.eventTitle,
            eventDate: ticketedData.eventDate,
            startTime: ticketedData.startTime,
            endTime: ticketedData.endTime,
            venueName: ticketedData.venueName,
            city: ticketedData.city,
            bookingId: ticketedData.bookingId,
            totalAmount: ticketedData.totalAmount,
            tierSummary: ticketedData.tierSummary,
            tickets: ticketedData.attendees.map((a) => ({
              fullName: a.fullName,
              ticketName: a.ticketName,
              cid: a.cid,
            })),
          },
          inlineQrs: ticketedData.attendees.map((a) => ({
            cid: a.cid,
            buffer: a.qrPngBuffer,
          })),
          ticketsPdfBuffer,
        });

        if (resend) {
          await this.prisma.order.update({
            where: { id: orderId },
            data: { ticketEmailSentAt: new Date() },
          });
        }
      } catch (error) {
        if (claimed) {
          await this.prisma.order
            .update({ where: { id: orderId }, data: { ticketEmailSentAt: null } })
            .catch(() => undefined);
        }
        this.logger.error(
          `Failed to process ticketed confirmation mail job for order ${orderId}: ${(error as Error).message}`,
        );
        throw error;
      }
      return;
    }

    try {
      // persistForOrder renders + uploads the full ticket PDF and the invoice so
      // the download endpoints can serve them. In parallel we build one ticket PDF
      // per email recipient: each attendee gets only their own ticket, and the
      // booker's bucket additionally carries the invoice.
      const [, { buffer: invoiceBuffer }, { eventTitle, recipients }] = await Promise.all([
        this.ticketPdfService.persistForOrder(orderId),
        this.invoicePdfService.persistForOrder(orderId),
        this.ticketPdfService.generateRecipientTickets(orderId),
      ]);

      if (recipients.length === 0) {
        this.logger.warn(`No emailable recipients for order ${orderId}: nobody has an email address`);
        return;
      }

      for (const recipient of recipients) {
        await this.mailService.sendTicketConfirmation(
          recipient.email,
          eventTitle,
          recipient.buffer,
          recipient.isBooker ? invoiceBuffer : undefined,
        );
      }
    } catch (error) {
      this.logger.error(`Failed to process ticket-confirmation mail job: ${(error as Error).message}`);
    }
  }
}
