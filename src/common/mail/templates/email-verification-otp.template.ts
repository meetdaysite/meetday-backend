export function emailVerificationOtpTemplate(otp: string): string {
  return `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 560px; margin: 0 auto; padding: 24px; color: #111827;">
      <div style="border: 2px solid #000000; border-radius: 16px; overflow: hidden; background: #FFFFFF;">
        <div style="background: #EE2C2C; padding: 18px 24px; border-bottom: 2px solid #000000;">
          <h1 style="margin: 0; font-size: 20px; font-weight: 800; color: #FFFFFF; letter-spacing: 0.02em;">
            Meetday Email Verification
          </h1>
        </div>
        <div style="padding: 24px;">
          <p style="margin: 0 0 14px; font-size: 15px; line-height: 1.5; color: #1F2937;">
            Use the 6-digit verification code below to verify and link your email address to your Meetday account:
          </p>
          <div style="margin: 22px 0; text-align: center;">
            <span style="display: inline-block; background: #FFC940; border: 2px solid #000000; border-radius: 12px; padding: 14px 28px; font-family: monospace; font-size: 30px; font-weight: 900; letter-spacing: 0.28em; color: #000000;">
              ${otp}
            </span>
          </div>
          <p style="margin: 0 0 10px; font-size: 13px; line-height: 1.5; color: #4B5563;">
            This code expires in <strong>10 minutes</strong>. Never share it with anyone.
          </p>
          <p style="margin: 0; font-size: 12px; color: #6B7280;">
            If you didn't request this verification code, you can safely ignore this email.
          </p>
        </div>
      </div>
    </div>
  `;
}
