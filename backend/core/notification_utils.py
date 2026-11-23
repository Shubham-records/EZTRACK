import asyncio
import logging
import smtplib
from email.mime.text import MIMEText
from email.mime.multipart import MIMEMultipart

from core.config import settings

logger = logging.getLogger(__name__)

SMTP_SERVER = "smtp.gmail.com"
SMTP_PORT = 465

# Shared constant used by both the email template and OTPStore.expiresAt
OTP_EXPIRY_MINUTES = 10


def _send_otp_via_resend(to_email: str, otp: str) -> bool:
    """Send OTP email using Resend API."""
    try:
        import resend
        resend.api_key = settings.RESEND_API_KEY
        from_email = settings.RESEND_FROM_EMAIL or "onboarding@resend.dev"
        body = f"""
        <html>
          <body>
            <h2>EZTRACK Security</h2>
            <p>Your one-time password (OTP) is: <strong>{otp}</strong></p>
            <p>This code will expire in {OTP_EXPIRY_MINUTES} minutes. Please do not share this code with anyone.</p>
          </body>
        </html>
        """
        params = {
            "from": from_email,
            "to": [to_email],
            "subject": "Your EZTRACK Verification Code",
            "html": body,
        }
        res = resend.Emails.send(params)
        logger.info("Sent OTP email to %s via Resend (id: %s)", to_email, res.get("id"))
        return True
    except Exception as e:
        logger.error("Failed to send OTP email to %s via Resend: %s", to_email, e)
        return False


def _send_otp_email_sync(to_email: str, otp: str) -> bool:
    """
    Sends OTP email with automatic fallback:
    1. Attempts Resend API first (fast HTTPS, works on cloud hosting like Render where SMTP ports are blocked).
    2. If Resend is not configured or fails, falls back to SMTP (with a short timeout).
    """
    # 1. Try Resend first if configured
    if settings.RESEND_API_KEY:
        if _send_otp_via_resend(to_email, otp):
            return True
        logger.warning("Resend failed to send OTP to %s. Falling back to SMTP...", to_email)

    # 2. Fallback to SMTP if configured
    if settings.SMTP_USERNAME and settings.SMTP_PASSWORD:
        msg = MIMEMultipart()
        msg['From'] = settings.SMTP_USERNAME
        msg['To'] = to_email
        msg['Subject'] = "Your EZTRACK Verification Code"

        body = f"""
        <html>
          <body>
            <h2>EZTRACK Security</h2>
            <p>Your one-time password (OTP) is: <strong>{otp}</strong></p>
            <p>This code will expire in {OTP_EXPIRY_MINUTES} minutes. Please do not share this code with anyone.</p>
          </body>
        </html>
        """
        msg.attach(MIMEText(body, 'html'))

        try:
            server = smtplib.SMTP_SSL(SMTP_SERVER, SMTP_PORT, timeout=5)
            server.login(settings.SMTP_USERNAME, settings.SMTP_PASSWORD)
            server.sendmail(settings.SMTP_USERNAME, to_email, msg.as_string())
            server.quit()
            logger.info("Sent OTP email to %s via SMTP", to_email)
            return True
        except Exception as e:
            logger.warning("SMTP failed to send OTP to %s: %s", to_email, e)

    return False


async def send_otp_email(to_email: str, otp: str) -> bool:
    has_smtp = bool(settings.SMTP_USERNAME and settings.SMTP_PASSWORD)
    has_resend = bool(settings.RESEND_API_KEY)

    if not has_smtp and not has_resend:
        import os
        env = os.getenv("VERCEL_ENV", os.getenv("ENVIRONMENT", "development")).lower()
        is_production = env in ("production", "preview")
        if is_production:
            logger.error(
                "SEC-OTP: Neither SMTP nor Resend credentials configured in PRODUCTION (%s). "
                "OTP email to %s was NOT sent. "
                "Set SMTP_USERNAME/SMTP_PASSWORD or RESEND_API_KEY environment variable.",
                env,
                to_email,
            )
            return False
        else:
            logger.warning(
                "Neither SMTP nor Resend configured — OTP email to %s was NOT sent. "
                "Set SMTP_USERNAME/SMTP_PASSWORD or RESEND_API_KEY environment variable.",
                to_email,
            )
            return True

    loop = asyncio.get_running_loop()
    return await loop.run_in_executor(None, _send_otp_email_sync, to_email, otp)
