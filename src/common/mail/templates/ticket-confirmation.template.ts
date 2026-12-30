function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#x27;');
}

export function ticketConfirmationTemplate(
  eventTitle: string,
  opts: { hasInvoice?: boolean } = {},
): string {
  const attachmentLine = opts.hasInvoice
    ? 'Your booking is confirmed! Find your ticket and tax invoice attached as PDFs.'
    : "You're all set! Find your ticket attached as a PDF.";
  return `
    <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
      <h2>You're going to ${escapeHtml(eventTitle)}!</h2>
      <p>Hi there,</p>
      <p>${attachmentLine}</p>
      <p>See you at the event!</p>
      <br/>
      <p>— The Meetday Team</p>
    </div>
  `;
}

export interface TicketedConfirmationEmailContent {
  eventTitle: string;
  eventDate: string;
  startTime?: string;
  endTime?: string;
  venueName?: string;
  city?: string;
  bookingId: string;
  buyerName?: string;
  buyerEmail?: string;
  communityName?: string | null;
  isPartner?: boolean;
  subtotal?: number;
  discountAmount?: number;
  couponCode?: string | null;
  platformFee?: number;
  taxAmount?: number;
  totalAmount: number;
  razorpayPaymentId?: string | null;
  confirmedAt?: string;
  tierSummary: Array<{ name: string; quantity: number; unitPrice: number }>;
  tickets: Array<{
    fullName: string;
    ticketName: string;
    cid: string;
  }>;
}

function formatInr(amount: number): string {
  return `&#8377;${amount.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
}

export function ticketedOrderConfirmationTemplate(data: TicketedConfirmationEmailContent): string {
  const timeText = [data.startTime, data.endTime].filter(Boolean).join(' – ');
  const venueText = [data.venueName, data.city].filter(Boolean).join(', ');
  const amountText = data.totalAmount === 0 ? 'Free' : formatInr(data.totalAmount);
  const hasDiscount = typeof data.discountAmount === 'number' && data.discountAmount > 0;
  const hasPlatformFee = typeof data.platformFee === 'number' && data.platformFee > 0;
  const hasTax = typeof data.taxAmount === 'number' && data.taxAmount > 0;
  const showBreakdownRows =
    typeof data.subtotal === 'number' &&
    (hasDiscount || hasPlatformFee || hasTax || data.subtotal !== data.totalAmount);

  const tierRows = data.tierSummary
    .map(
      (t) =>
        `<tr>
          <td style="padding:6px 0;color:#111;font-size:13px;">${escapeHtml(t.name)} &times; ${t.quantity}</td>
          <td style="padding:6px 0;color:#111;font-size:13px;text-align:right;font-weight:600;">${
            t.unitPrice === 0 ? 'Free' : formatInr(t.unitPrice * t.quantity)
          }</td>
        </tr>`,
    )
    .join('');

  const breakdownRows = showBreakdownRows
    ? `
      <tr>
        <td style="padding:4px 0;color:#4b5563;font-size:12px;">Base Price</td>
        <td style="padding:4px 0;color:#4b5563;font-size:12px;text-align:right;">${formatInr(data.subtotal!)}</td>
      </tr>
      ${
        hasDiscount
          ? `<tr>
              <td style="padding:4px 0;color:#15803d;font-size:12px;">Discount${data.couponCode ? ` (${escapeHtml(data.couponCode)})` : ''}</td>
              <td style="padding:4px 0;color:#15803d;font-size:12px;text-align:right;">-${formatInr(data.discountAmount!)}</td>
            </tr>`
          : ''
      }
      ${
        hasPlatformFee
          ? `<tr>
              <td style="padding:4px 0;color:#4b5563;font-size:12px;">Base Fee (5%)</td>
              <td style="padding:4px 0;color:#4b5563;font-size:12px;text-align:right;">${formatInr(data.platformFee!)}</td>
            </tr>`
          : ''
      }
      ${
        hasTax
          ? `<tr>
              <td style="padding:4px 0;color:#4b5563;font-size:12px;">GST on Base Fee (18%)</td>
              <td style="padding:4px 0;color:#4b5563;font-size:12px;text-align:right;">${formatInr(data.taxAmount!)}</td>
            </tr>`
          : ''
      }`
    : '';

  const paymentRefText = data.razorpayPaymentId
    ? escapeHtml(data.razorpayPaymentId)
    : data.totalAmount === 0
      ? 'Free Order'
      : 'Paid via Razorpay';

  const qrCards = data.tickets
    .map(
      (t, idx) => `
      <div style="border:1px solid #e5e7eb;border-radius:12px;padding:16px;margin-bottom:12px;text-align:center;background:#fafafa;">
        <div style="font-size:11px;text-transform:uppercase;letter-spacing:0.06em;color:#6b7280;margin-bottom:4px;">
          Ticket ${idx + 1} of ${data.tickets.length}
        </div>
        <div style="font-size:15px;font-weight:700;color:#111827;">${escapeHtml(t.ticketName)}</div>
        <div style="font-size:13px;color:#4b5563;margin-bottom:10px;">${escapeHtml(t.fullName)}</div>
        <img src="cid:${escapeHtml(t.cid)}" alt="Ticket QR ${idx + 1}" width="180" height="180" style="display:inline-block;border:1px solid #e5e7eb;border-radius:8px;background:#ffffff;padding:6px;" />
      </div>`,
    )
    .join('');

  return `
    <div style="font-family:Helvetica Neue,Arial,sans-serif;max-width:600px;margin:0 auto;color:#111827;padding:24px 16px;">
      <p style="margin:0 0 6px 0;font-size:12px;text-transform:uppercase;letter-spacing:0.06em;color:#15803d;font-weight:700;">
        Payment Confirmed &middot; Official Booking Receipt
      </p>
      <h2 style="margin:0 0 8px 0;font-size:22px;">You're going to ${escapeHtml(data.eventTitle)}!</h2>
      <p style="margin:0 0 18px 0;font-size:14px;color:#4b5563;">
        Booking Code: <strong style="font-family:monospace;color:#111827;">${escapeHtml(data.bookingId)}</strong>
      </p>

      <div style="border:1px solid #e5e7eb;border-radius:12px;padding:16px;margin-bottom:18px;background:#ffffff;">
        ${data.buyerName ? `<p style="margin:0 0 6px 0;font-size:13px;"><strong>Purchased By:</strong> ${escapeHtml(data.buyerName)}${data.buyerEmail ? ` (${escapeHtml(data.buyerEmail)})` : ''}</p>` : ''}
        ${data.communityName ? `<p style="margin:0 0 6px 0;font-size:13px;"><strong>${data.isPartner ? 'Partner' : 'Community'}:</strong> ${escapeHtml(data.communityName)}</p>` : ''}
        <p style="margin:0 0 6px 0;font-size:13px;"><strong>Payment Reference:</strong> <span style="font-family:monospace;">${paymentRefText}</span>${data.confirmedAt ? ` &middot; ${escapeHtml(data.confirmedAt)}` : ''}</p>
        ${data.eventDate ? `<p style="margin:0 0 6px 0;font-size:13px;"><strong>Date:</strong> ${escapeHtml(data.eventDate)}${timeText ? ` (${escapeHtml(timeText)})` : ''}</p>` : ''}
        ${venueText ? `<p style="margin:0 0 10px 0;font-size:13px;"><strong>Venue:</strong> ${escapeHtml(venueText)}</p>` : ''}
        <table style="width:100%;border-collapse:collapse;border-top:1px solid #f3f4f6;margin-top:8px;">
          ${tierRows}
          ${breakdownRows}
          <tr style="border-top:1px solid #e5e7eb;">
            <td style="padding:8px 0 0 0;font-size:14px;font-weight:700;">Amount Paid</td>
            <td style="padding:8px 0 0 0;font-size:14px;font-weight:700;text-align:right;">${amountText}</td>
          </tr>
        </table>
      </div>

      <p style="margin:0 0 12px 0;font-size:13px;background:#fef3c7;border:1px solid #fcd34d;color:#92400e;border-radius:8px;padding:10px 12px;">
        <strong>Important:</strong> Each QR admits one person once; do not post it publicly. Your full tickets PDF is also attached.
      </p>

      ${qrCards}

      <p style="margin:18px 0 0 0;font-size:13px;color:#6b7280;">See you at the event!<br/>— The Meetday Team</p>
    </div>
  `;
}
