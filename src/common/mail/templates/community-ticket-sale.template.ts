function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#x27;');
}

export interface CommunityTicketSaleEmailContent {
  communityName: string;
  organizerFirstName?: string;
  eventTitle: string;
  eventDate: string;
  startTime?: string;
  endTime?: string;
  venueName?: string;
  city?: string;
  bookingId: string;
  buyerName: string;
  totalTicketsOrdered: number;
  tierBreakdown: Array<{ name: string; quantity: number }>;
  couponCode?: string | null;
  communityAllocation: {
    maxTickets: number | null;
    soldCount: number;
    remaining: number | null;
    tierCaps?: Array<{
      ticketName: string;
      maxTickets: number | null;
      soldCount: number;
      remaining: number | null;
    }>;
  };
  eventTierRemaining: Array<{
    name: string;
    totalCapacity: number;
    soldCount: number;
    remaining: number;
  }>;
}

export function communityTicketSaleTemplate(data: CommunityTicketSaleEmailContent): string {
  const greetingName = data.organizerFirstName?.trim() || data.communityName;
  const timeText = [data.startTime, data.endTime].filter(Boolean).join(' – ');
  const venueText = [data.venueName, data.city].filter(Boolean).join(', ');

  const orderedRows = data.tierBreakdown
    .map(
      (t) =>
        `<tr>
          <td style="padding:6px 0;color:#111827;font-size:13px;">${escapeHtml(t.name)}</td>
          <td style="padding:6px 0;color:#111827;font-size:13px;text-align:right;font-weight:700;">&times; ${t.quantity}</td>
        </tr>`,
    )
    .join('');

  const eventRemainingRows = data.eventTierRemaining
    .map(
      (t) =>
        `<tr>
          <td style="padding:6px 0;color:#111827;font-size:13px;">${escapeHtml(t.name)}</td>
          <td style="padding:6px 0;color:#4b5563;font-size:13px;text-align:right;">${t.soldCount} / ${t.totalCapacity} sold</td>
          <td style="padding:6px 0;color:${t.remaining > 0 ? '#15803d' : '#b91c1c'};font-size:13px;text-align:right;font-weight:700;">${t.remaining} left</td>
        </tr>`,
    )
    .join('');

  const allocationSummary =
    data.communityAllocation.maxTickets !== null
      ? `<strong>${data.communityAllocation.remaining ?? 0}</strong> remaining out of <strong>${data.communityAllocation.maxTickets}</strong> (${data.communityAllocation.soldCount} sold through ${escapeHtml(data.communityName)})`
      : `<strong>${data.communityAllocation.soldCount}</strong> sold through ${escapeHtml(data.communityName)}`;

  const communityTierRows = (data.communityAllocation.tierCaps ?? [])
    .map((cap) => {
      const quotaText =
        cap.maxTickets !== null
          ? `${cap.soldCount} / ${cap.maxTickets} sold`
          : `${cap.soldCount} sold (unlimited)`;
      const remainingText =
        cap.maxTickets !== null
          ? `${cap.remaining ?? 0} left`
          : 'No cap';
      const remainingColor =
        cap.maxTickets !== null && (cap.remaining ?? 0) <= 0 ? '#b91c1c' : '#15803d';
      return `<tr>
        <td style="padding:5px 0;color:#111827;font-size:13px;">${escapeHtml(cap.ticketName)}</td>
        <td style="padding:5px 0;color:#4b5563;font-size:13px;text-align:right;">${quotaText}</td>
        <td style="padding:5px 0;color:${remainingColor};font-size:13px;text-align:right;font-weight:700;">${remainingText}</td>
      </tr>`;
    })
    .join('');

  const communityTierSection = communityTierRows
    ? `<p style="margin:0 0 6px 0;font-size:12px;font-weight:700;color:#4b5563;text-transform:uppercase;">Your Community Category Quotas</p>
       <table style="width:100%;border-collapse:collapse;margin-bottom:14px;">
         <tbody>${communityTierRows}</tbody>
       </table>`
    : '';

  return `
    <div style="font-family:Helvetica Neue,Arial,sans-serif;max-width:600px;margin:0 auto;color:#111827;padding:24px 16px;">
      <p style="margin:0 0 6px 0;font-size:12px;text-transform:uppercase;letter-spacing:0.06em;color:#6b7280;font-weight:700;">
        Community Ticket Alert &middot; ${escapeHtml(data.communityName)}
      </p>
      <h2 style="margin:0 0 10px 0;font-size:21px;">New Ticket Order for ${escapeHtml(data.eventTitle)}</h2>
      <p style="margin:0 0 18px 0;font-size:14px;color:#374151;line-height:1.5;">
        Hi ${escapeHtml(greetingName)},<br/>
        <strong>${escapeHtml(data.buyerName)}</strong> just ordered <strong>${data.totalTicketsOrdered} ticket${data.totalTicketsOrdered === 1 ? '' : 's'}</strong> using your community access link.
      </p>

      <div style="border:1px solid #e5e7eb;border-radius:12px;padding:16px;margin-bottom:16px;background:#ffffff;">
        <p style="margin:0 0 6px 0;font-size:13px;"><strong>Booking Reference:</strong> <span style="font-family:monospace;">${escapeHtml(data.bookingId)}</span></p>
        ${data.eventDate ? `<p style="margin:0 0 6px 0;font-size:13px;"><strong>Event Date:</strong> ${escapeHtml(data.eventDate)}${timeText ? ` (${escapeHtml(timeText)})` : ''}</p>` : ''}
        ${venueText ? `<p style="margin:0 0 10px 0;font-size:13px;"><strong>Venue:</strong> ${escapeHtml(venueText)}</p>` : ''}
        ${data.couponCode ? `<p style="margin:0 0 10px 0;font-size:13px;"><strong>Coupon Applied:</strong> <span style="font-family:monospace;background:#f3f4f6;padding:2px 6px;border-radius:4px;">${escapeHtml(data.couponCode)}</span></p>` : ''}
        <table style="width:100%;border-collapse:collapse;border-top:1px solid #f3f4f6;margin-top:8px;">
          <thead>
            <tr>
              <th style="padding:6px 0;text-align:left;font-size:11px;text-transform:uppercase;color:#6b7280;">Ticket Category</th>
              <th style="padding:6px 0;text-align:right;font-size:11px;text-transform:uppercase;color:#6b7280;">Qty Ordered</th>
            </tr>
          </thead>
          <tbody>
            ${orderedRows}
          </tbody>
        </table>
      </div>

      <div style="border:1px solid #e5e7eb;border-radius:12px;padding:16px;background:#f9fafb;">
        <p style="margin:0 0 8px 0;font-size:13px;font-weight:700;color:#111827;">Remaining Tickets Overview</p>
        <p style="margin:0 0 12px 0;font-size:13px;color:#374151;">Community Allocation: ${allocationSummary}</p>
        ${communityTierSection}
        <table style="width:100%;border-collapse:collapse;border-top:1px solid #e5e7eb;">
          <thead>
            <tr>
              <th style="padding:6px 0;text-align:left;font-size:11px;text-transform:uppercase;color:#6b7280;">Event Tier</th>
              <th style="padding:6px 0;text-align:right;font-size:11px;text-transform:uppercase;color:#6b7280;">Progress</th>
              <th style="padding:6px 0;text-align:right;font-size:11px;text-transform:uppercase;color:#6b7280;">Remaining</th>
            </tr>
          </thead>
          <tbody>
            ${eventRemainingRows}
          </tbody>
        </table>
      </div>

      <p style="margin:18px 0 0 0;font-size:12px;color:#6b7280;">
        The buyer's payment confirmation and entry QR passes have been emailed directly to the purchaser.<br/>— The Meetday Team
      </p>
    </div>
  `;
}
