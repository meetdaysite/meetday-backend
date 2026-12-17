import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Resend } from 'resend';
import { kycFailedTemplate } from './templates/kyc-failed.template';
import { kycVerifiedTemplate } from './templates/kyc-verified.template';
import { hostApprovedTemplate } from './templates/host-approved.template';
import { hostRejectedTemplate } from './templates/host-rejected.template';
import { subscriptionActivatedTemplate } from './templates/subscription-activated.template';
import { subscriptionLapsedTemplate } from './templates/subscription-lapsed.template';
import { adminInviteTemplate, toRoleLabel } from './templates/admin-invite.template';
import { eventApprovedTemplate } from './templates/event-approved.template';
import { eventRejectedTemplate } from './templates/event-rejected.template';
import { scannerInviteTemplate } from './templates/scanner-invite.template';
import { refundInitiatedTemplate } from './templates/refund-initiated.template';
import { refundCompletedTemplate } from './templates/refund-completed.template';
import { refundFailedTemplate } from './templates/refund-failed.template';
import { eventCancelledAttendeeTemplate } from './templates/event-cancelled-attendee.template';
import { eventVenueChangedTemplate } from './templates/event-venue-changed.template';
import {
  ticketConfirmationTemplate,
  ticketedOrderConfirmationTemplate,
  type TicketedConfirmationEmailContent,
} from './templates/ticket-confirmation.template';
import {
  communityTicketSaleTemplate,
  type CommunityTicketSaleEmailContent,
} from './templates/community-ticket-sale.template';
import { newHostSignupTemplate } from './templates/new-host-signup.template';
import { newBrandSignupTemplate } from './templates/new-brand-signup.template';
import { sponsorshipSubmittedTemplate } from './templates/sponsorship-submitted.template';
import { communityProfileSubmittedTemplate } from './templates/community-profile-submitted.template';
import { errorAlertTemplate } from './templates/error-alert.template';
import { userActionTemplate } from './templates/user-action.template';
import { brandInterestTemplate } from './templates/brand-interest.template';
import { announcementTemplate } from './templates/announcement.template';
import { unreadChatMessageTemplate } from './templates/unread-chat-message.template';
import { teamInviteTemplate } from './templates/team-invite.template';
import { emailVerificationOtpTemplate } from './templates/email-verification-otp.template';

import { StorageService } from '../storage/storage.service';

// Admin-facing operational alerts (new signups, pending reviews) are sent from a distinct
// address from the regular user-facing transactional emails (host-approved, tickets, etc).
const ADMIN_NOTIFICATIONS_FROM = 'info@meetday.ai';

@Injectable()
export class MailService {
  private readonly logger = new Logger(MailService.name);
  private readonly resend: Resend;
  private readonly from: string;

  constructor(
    private readonly configService: ConfigService,
    private readonly storageService: StorageService,
  ) {
    this.from = this.configService.get<string>('mail.from');
    this.resend = new Resend(this.configService.get<string>('mail.apiKey'));
  }

  private async sendMail(to: string, subject: string, html: string, from: string = this.from): Promise<void> {
    const { error } = await this.resend.emails.send({ from, to, subject, html });
    if (error) {
      this.logger.error(`Failed to send email to ${to}: ${error.message}`);
    } else {
      this.logger.log(`Email sent to ${to}: ${subject}`);
    }
  }

  async sendTicketConfirmation(
    to: string,
    eventTitle: string,
    ticketBuffer: Buffer,
    invoiceBuffer?: Buffer,
  ): Promise<void> {
    const attachments: Array<{ filename: string; content: Buffer }> = [
      { filename: 'tickets.pdf', content: ticketBuffer },
    ];
    // The tax invoice goes to the booker only; plain attendees get just their ticket.
    if (invoiceBuffer) {
      attachments.push({ filename: 'invoice.pdf', content: invoiceBuffer });
    }

    const { error } = await this.resend.emails.send({
      from: this.from,
      to,
      subject: `Your tickets for ${eventTitle} — Meetday`,
      html: ticketConfirmationTemplate(eventTitle, { hasInvoice: !!invoiceBuffer }),
      attachments,
    });
    if (error) {
      this.logger.error(`Failed to send ticket confirmation to ${to}: ${error.message}`);
    } else {
      this.logger.log(`Ticket confirmation email sent to ${to}`);
    }
  }

  buildTicketedOrderEmailPayload(params: {
    to: string;
    content: TicketedConfirmationEmailContent;
    inlineQrs: Array<{ cid: string; buffer: Buffer }>;
    ticketsPdfBuffer?: Buffer;
  }) {
    const attachments: Array<{
      filename: string;
      content: Buffer;
      contentType?: string;
      contentId?: string;
    }> = [
      ...params.inlineQrs.map((qr, idx) => ({
        filename: `ticket-qr-${idx + 1}.png`,
        content: qr.buffer,
        contentType: 'image/png',
        contentId: qr.cid,
      })),
    ];

    if (params.ticketsPdfBuffer) {
      attachments.push({
        filename: 'tickets.pdf',
        content: params.ticketsPdfBuffer,
        contentType: 'application/pdf',
      });
    }

    return {
      from: this.from,
      to: params.to,
      subject: `Payment & Ticket Confirmation for ${params.content.eventTitle} — Meetday`,
      html: ticketedOrderConfirmationTemplate(params.content),
      attachments,
    };
  }

  async sendTicketedOrderConfirmation(params: {
    to: string;
    content: TicketedConfirmationEmailContent;
    inlineQrs: Array<{ cid: string; buffer: Buffer }>;
    ticketsPdfBuffer?: Buffer;
  }): Promise<void> {
    const payload = this.buildTicketedOrderEmailPayload(params);
    const { error } = await this.resend.emails.send(payload);
    if (error) {
      this.logger.error(`Failed to send ticketed confirmation to ${params.to}: ${error.message}`);
      throw new Error(`Email send failed: ${error.message}`);
    }
    this.logger.log(`Ticketed confirmation email sent to ${params.to}`);
  }

  buildCommunityTicketSaleEmailPayload(params: {
    to: string;
    content: CommunityTicketSaleEmailContent;
  }) {
    return {
      from: this.from,
      to: params.to,
      subject: `New Ticket Order (${params.content.totalTicketsOrdered}) for ${params.content.eventTitle} — Meetday`,
      html: communityTicketSaleTemplate(params.content),
    };
  }

  async sendCommunityTicketSaleNotification(params: {
    to: string;
    content: CommunityTicketSaleEmailContent;
  }): Promise<void> {
    const payload = this.buildCommunityTicketSaleEmailPayload(params);
    const { error } = await this.resend.emails.send(payload);
    if (error) {
      this.logger.error(`Failed to send community sale summary to ${params.to}: ${error.message}`);
      throw new Error(`Community notification email failed: ${error.message}`);
    }
    this.logger.log(`Community sale summary sent to ${params.to}`);
  }

  async sendKycFailed(to: string, hostName: string, reason: string | null): Promise<void> {
    await this.sendMail(to, 'KYC Verification Failed — Meetday', kycFailedTemplate(hostName, reason));
  }

  async sendKycVerified(to: string, hostName: string): Promise<void> {
    await this.sendMail(to, 'KYC Verified — Meetday', kycVerifiedTemplate(hostName));
  }

  async sendUnreadChatMessage(to: string, name: string, unreadCount: number, ctaUrl: string): Promise<void> {
    const subject = unreadCount > 1 ? `You have ${unreadCount} unread messages on Meetday` : 'You have a new message on Meetday';
    await this.sendMail(to, subject, unreadChatMessageTemplate(name, unreadCount, ctaUrl));
  }

  async sendHostApproved(to: string, hostName: string): Promise<void> {
    await this.sendMail(to, "You're approved as a Meetday Host!", hostApprovedTemplate(hostName));
  }

  async sendHostWelcome(to: string, hostName: string, hostEmail: string): Promise<void> {
    await this.sendMail(to, 'New host registered — Meetday', newHostSignupTemplate(hostName, hostEmail), ADMIN_NOTIFICATIONS_FROM);
  }

  async sendBrandWelcome(to: string, brandName: string, brandEmail: string): Promise<void> {
    await this.sendMail(to, 'New brand registered — Meetday', newBrandSignupTemplate(brandName, brandEmail), ADMIN_NOTIFICATIONS_FROM);
  }

  async sendSponsorshipSubmitted(to: string, hostName: string, proposalName: string): Promise<void> {
    await this.sendMail(
      to,
      'New sponsorship proposal pending review — Meetday',
      sponsorshipSubmittedTemplate(hostName, proposalName),
      ADMIN_NOTIFICATIONS_FROM,
    );
  }

  async sendCommunityProfileSubmitted(to: string, hostName: string, communityName: string): Promise<void> {
    await this.sendMail(
      to,
      'New community profile pending review — Meetday',
      communityProfileSubmittedTemplate(hostName, communityName),
      ADMIN_NOTIFICATIONS_FROM,
    );
  }

  async sendErrorAlert(to: string, context: string, message: string, userLabel?: string): Promise<void> {
    await this.sendMail(
      to,
      `Unexpected error in ${context} — Meetday`,
      errorAlertTemplate(context, message, userLabel),
      ADMIN_NOTIFICATIONS_FROM,
    );
  }

  async sendBrandInterest(
    to: string,
    communityName: string,
    proposalName: string,
    brandName: string,
    brandEmail: string,
    categories: string[],
    socialLinks: Record<string, string | undefined>,
  ): Promise<void> {
    await this.sendMail(
      to,
      `${brandName} brand is interested to sponsor ${communityName} — Meetday`,
      brandInterestTemplate(communityName, proposalName, brandName, brandEmail, categories, socialLinks),
      ADMIN_NOTIFICATIONS_FROM,
    );
  }

  async sendUserAction(to: string, userLabel: string, method: string, path: string): Promise<void> {
    await this.sendMail(to, `User action: ${method} ${path} — Meetday`, userActionTemplate(userLabel, method, path), ADMIN_NOTIFICATIONS_FROM);
  }

  async sendAnnouncement(
    to: string,
    subject: string,
    message: string,
    attachments?: Array<{ name: string; key: string; size?: number; type: string }>,
  ): Promise<void> {
    const mailAttachments: Array<{ filename: string; content: Buffer }> = [];
    if (attachments && attachments.length > 0) {
      for (const att of attachments) {
        try {
          const buffer = await this.storageService.getFileBuffer(att.key);
          mailAttachments.push({ filename: att.name, content: buffer });
        } catch (err) {
          this.logger.error(`Failed to fetch attachment buffer for key ${att.key}: ${(err as Error).message}`);
        }
      }
    }

    const html = announcementTemplate(subject, message, attachments);
    if (mailAttachments.length > 0) {
      const { error } = await this.resend.emails.send({
        from: this.from,
        to,
        subject,
        html,
        attachments: mailAttachments,
      });
      if (error) {
        this.logger.error(`Failed to send email to ${to}: ${error.message}`);
      } else {
        this.logger.log(`Email sent to ${to}: ${subject} (with ${mailAttachments.length} attachments)`);
      }
    } else {
      await this.sendMail(to, subject, html);
    }
  }

  async sendHostRejected(to: string, hostName: string, reason: string): Promise<void> {
    await this.sendMail(to, 'Update on your Meetday Host Application', hostRejectedTemplate(hostName, reason));
  }

  async sendSubscriptionActivated(
    to: string,
    hostName: string,
    plan: string,
    billingCycle: string,
  ): Promise<void> {
    await this.sendMail(
      to,
      `Your ${plan} plan is now active — Meetday`,
      subscriptionActivatedTemplate(hostName, plan, billingCycle),
    );
  }

  async sendSubscriptionLapsed(to: string, hostName: string, plan: string): Promise<void> {
    await this.sendMail(to, 'Your Meetday subscription has expired', subscriptionLapsedTemplate(hostName, plan));
  }

  async sendAdminInvite(to: string, roleName: string, resetLink: string): Promise<void> {
    await this.sendMail(to, `You've been invited to Meetday as ${toRoleLabel(roleName)}`, adminInviteTemplate(to, roleName, resetLink));
  }

  async sendTeamInvite(to: string, inviterName: string, accountName: string, accountTypeLabel: string, signupUrl: string): Promise<void> {
    await this.sendMail(
      to,
      `Join ${accountName}'s Dashboard on Meetday`,
      teamInviteTemplate(inviterName, accountName, accountTypeLabel, signupUrl),
    );
  }

  async sendEventApproved(to: string, hostName: string, eventTitle: string): Promise<void> {
    await this.sendMail(to, 'Your event has been approved — Meetday', eventApprovedTemplate(hostName, eventTitle));
  }

  async sendEventRejected(to: string, hostName: string, eventTitle: string, remark: string): Promise<void> {
    await this.sendMail(to, 'Update on your Meetday event listing', eventRejectedTemplate(hostName, eventTitle, remark));
  }

  async sendScannerInvite(
    to: string,
    staffName: string,
    eventTitle: string,
    scannerUrl: string,
    expiresAt: Date,
  ): Promise<void> {
    await this.sendMail(
      to,
      `You've been assigned as a ticket scanner for ${eventTitle} — Meetday`,
      scannerInviteTemplate(staffName, eventTitle, scannerUrl, expiresAt),
    );
  }

  async sendRefundInitiated(to: string, firstName: string, amountRupees: number, eventTitle: string): Promise<void> {
    await this.sendMail(to, `Refund initiated for ${eventTitle} — Meetday`, refundInitiatedTemplate(firstName, amountRupees, eventTitle));
  }

  async sendRefundCompleted(to: string, firstName: string, amountRupees: number, eventTitle: string): Promise<void> {
    await this.sendMail(to, `Refund processed for ${eventTitle} — Meetday`, refundCompletedTemplate(firstName, amountRupees, eventTitle));
  }

  async sendRefundFailed(to: string, firstName: string, amountRupees: number): Promise<void> {
    await this.sendMail(to, 'Action required: refund issue — Meetday', refundFailedTemplate(firstName, amountRupees));
  }

  async sendEventCancelledAttendee(
    to: string,
    firstName: string,
    eventTitle: string,
    cancellationReason: string,
    refundAmountRupees: number,
  ): Promise<void> {
    await this.sendMail(
      to,
      `Event cancelled: ${eventTitle} — Meetday`,
      eventCancelledAttendeeTemplate(firstName, eventTitle, cancellationReason, refundAmountRupees),
    );
  }

  async sendEventVenueChanged(
    to: string,
    firstName: string,
    eventTitle: string,
    venueName: string | null,
    fullAddress: string | null,
    city: string | null,
  ): Promise<void> {
    await this.sendMail(
      to,
      `Venue changed: ${eventTitle} — Meetday`,
      eventVenueChangedTemplate(firstName, eventTitle, venueName, fullAddress, city),
    );
  }

  async sendEmailVerificationOtp(to: string, otp: string): Promise<void> {
    const { error } = await this.resend.emails.send({
      from: this.from,
      to,
      subject: `${otp} is your Meetday verification code`,
      html: emailVerificationOtpTemplate(otp),
    });
    if (error) {
      this.logger.error(`Failed to send email verification OTP to ${to}: ${error.message}`);
      throw new Error(`Could not send verification email: ${error.message}`);
    }
    this.logger.log(`Email verification OTP sent to ${to}`);
  }
}
