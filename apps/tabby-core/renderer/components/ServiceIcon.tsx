import React, { useEffect, useId, useState } from 'react';

interface Props {
  iconKey: string;
  accentColor?: string;
  customIconUrl?: string;
  faviconUrl?: string;
  name?: string;
  size?: number;
}

function isSafeImageSrc(src: string | undefined): boolean {
  if (!src) return false;
  return /^https?:\/\//i.test(src) || /^data:image\/(png|jpeg|gif|webp|x-icon|vnd\.microsoft\.icon|svg\+xml);base64,/i.test(src);
}

export const ServiceIcon: React.FC<Props> = ({
  iconKey,
  accentColor = '#38BDF8',
  customIconUrl,
  faviconUrl,
  name,
  size = 28,
}) => {
  const uid = useId();
  const rawImageSrc = customIconUrl || (iconKey === 'globe' ? faviconUrl : undefined);
  const imageSrc = isSafeImageSrc(rawImageSrc) ? rawImageSrc : undefined;
  const [imgFailed, setImgFailed] = useState(false);

  useEffect(() => {
    setImgFailed(false);
  }, [imageSrc]);

  if (imageSrc && !imgFailed) {
    return (
      <img
        src={imageSrc}
        alt=""
        width={size}
        height={size}
        onError={() => setImgFailed(true)}
        style={{
          width: size,
          height: size,
          borderRadius: Math.max(5, Math.round(size * 0.22)),
          objectFit: 'contain',
          display: 'block',
        }}
      />
    );
  }

  switch (iconKey) {
    case 'whatsapp':
      return (
        <svg width={size} height={size} viewBox="0 0 48 48" fill="none">
          <path
            d="M24 5C13.5 5 5 13.3 5 23.6c0 3.5 1 6.9 2.8 9.8L5 43l9.9-2.6c2.8 1.5 5.9 2.3 9.1 2.3 10.5 0 19-8.3 19-18.6S34.5 5 24 5Z"
            fill="#FFFFFF"
          />
          <path
            d="M24 8.2c-8.7 0-15.8 6.9-15.8 15.4 0 3.1.9 6.1 2.7 8.6l.4.6-1.7 5.8 6.1-1.6.6.3c2.4 1.4 5 2.1 7.7 2.1 8.7 0 15.8-6.9 15.8-15.4S32.7 8.2 24 8.2Z"
            fill="#25D366"
          />
          <path
            d="M19.3 15.6c-.4-.9-.8-.9-1.2-.9h-1c-.4 0-.9.1-1.4.7-.5.5-1.8 1.8-1.8 4.3s1.9 5 2.1 5.3c.3.3 3.6 5.8 9 7.9 4.4 1.7 5.3 1.4 6.3 1.3.9-.1 3.1-1.3 3.5-2.5.4-1.2.4-2.3.3-2.5-.1-.2-.5-.3-1-.6s-3.1-1.5-3.6-1.7c-.5-.2-.8-.3-1.2.3-.3.5-1.4 1.7-1.7 2-.3.4-.6.4-1.2.1-.5-.3-2.3-.8-4.3-2.7-1.6-1.4-2.7-3.2-3-3.7-.3-.5 0-.8.2-1.1.2-.2.5-.6.8-.9.3-.3.3-.5.5-.9.2-.3.1-.7 0-.9-.2-.3-1.1-2.8-1.5-3.8Z"
            fill="#FFFFFF"
          />
        </svg>
      );

    case 'telegram':
      return (
        <svg width={size} height={size} viewBox="0 0 48 48" fill="none">
          <defs>
            <linearGradient id={`${uid}-tg`} x1="24" y1="4" x2="24" y2="44" gradientUnits="userSpaceOnUse">
              <stop stopColor="#37AEE2" />
              <stop offset="1" stopColor="#1E96C8" />
            </linearGradient>
          </defs>
          <circle cx="24" cy="24" r="20" fill={`url(#${uid}-tg)`} />
          <path
            d="M34.2 15.2c.4-1.5-.5-2.1-1.8-1.6L11.7 21.5c-1.4.5-1.4 1.3-.3 1.7l5.3 1.6 12.2-7.7c.6-.4 1.1-.2.7.2l-9.9 8.9-.4 5.5c.6 0 .8-.3 1.1-.6l2.7-2.6 5.5 4.1c1 .6 1.7.3 2-.9l3.6-16.5Z"
            fill="#FFFFFF"
          />
        </svg>
      );

    case 'sms':
      return (
        <svg width={size} height={size} viewBox="0 0 48 48" fill="none">
          <path
            d="M24 7C13.5 7 5 14.4 5 23.6c0 4.5 2.1 8.6 5.5 11.6V42l7.6-3.9c1.9.5 3.9.8 5.9.8 10.5 0 19-7.4 19-16.6S34.5 7 24 7Z"
            fill="#669DF6"
          />
          <path
            d="M24 12.5c-7.5 0-13.5 4.9-13.5 11s6 11 13.5 11c1.6 0 3.1-.2 4.5-.6l5.4 2.8v-5.3c2.3-2 3.6-4.8 3.6-7.9 0-6.1-6-11-13.5-11Z"
            fill="#1A73E8"
          />
        </svg>
      );

    case 'discord':
      return (
        <svg width={size} height={size} viewBox="0 0 48 48" fill="none">
          <path
            d="M38.7 12.1A34.8 34.8 0 0 0 30 9.4c-.4.7-.8 1.6-1.1 2.3a32.1 32.1 0 0 0-9.8 0c-.3-.7-.7-1.6-1.1-2.3a34.6 34.6 0 0 0-8.7 2.7C3.8 20.4 2.3 28.4 3 36.4a35 35 0 0 0 10.6 5.4c.9-1.2 1.6-2.4 2.3-3.7a22.5 22.5 0 0 1-3.6-1.7c.3-.2.6-.5.9-.7 6.9 3.2 14.5 3.2 21.4 0 .3.2.6.5.9.7-1.1.7-2.4 1.3-3.6 1.7.7 1.3 1.4 2.5 2.3 3.7a34.8 34.8 0 0 0 10.6-5.4c.9-9.2-1.5-17.2-6.1-24.3ZM17 31.5c-2.1 0-3.8-1.9-3.8-4.3s1.7-4.3 3.8-4.3 3.8 1.9 3.8 4.3-1.7 4.3-3.8 4.3Zm14 0c-2.1 0-3.8-1.9-3.8-4.3s1.7-4.3 3.8-4.3 3.8 1.9 3.8 4.3-1.7 4.3-3.8 4.3Z"
            fill="#5865F2"
          />
        </svg>
      );

    case 'gmail':
      return (
        <svg width={size} height={size} viewBox="0 0 48 48" fill="none">
          <path d="M8 38h6V23.2L6 17v19a2 2 0 0 0 2 2Z" fill="#4285F4" />
          <path d="M34 38h6a2 2 0 0 0 2-2V17l-8 6.2V38Z" fill="#34A853" />
          <path d="M34 11v12.2l8-6.2v-3.5A4.5 4.5 0 0 0 34.8 10L34 11Z" fill="#FBBC04" />
          <path d="M14 23.2V11l10 7.5L34 11v12.2L24 30.7 14 23.2Z" fill="#EA4335" />
          <path d="M6 13.5V17l8 6.2V11l-.8-.6A4.5 4.5 0 0 0 6 13.5Z" fill="#C5221F" />
        </svg>
      );

    case 'calendar': {
      const today = new Date().getDate();
      return (
        <svg width={size} height={size} viewBox="0 0 48 48" fill="none">
          <rect x="6" y="7" width="36" height="34" rx="9" fill="#4285F4" />
          <path d="M6 16c0-5 4-9 9-9h18c5 0 9 4 9 9v2H6v-2Z" fill="#669DF6" />
          <text
            x="24"
            y="32"
            textAnchor="middle"
            fill="#FFFFFF"
            fontSize="19"
            fontWeight="700"
            fontFamily="Inter, -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif"
          >
            {today}
          </text>
        </svg>
      );
    }

    case 'x':
      return (
        <svg width={size} height={size} viewBox="0 0 48 48" fill="none">
          <rect x="5" y="5" width="38" height="38" rx="9" fill="#000000" stroke="rgba(255,255,255,0.16)" strokeWidth="1.2" />
          <path
            d="M26.6 22.1 35.8 11.5h-2.2l-8 9.2-6.4-9.2H11.8l9.6 14-9.6 11h2.2l8.4-9.7 6.7 9.7h7.4l-9.9-14.4Zm-3 3.5-1-1.4-7.8-11h3.4l6.3 8.9 1 1.4 8.2 11.6h-3.4l-6.7-9.5Z"
            fill="#FFFFFF"
          />
        </svg>
      );

    case 'home-assistant':
      return (
        <svg width={size} height={size} viewBox="0 0 48 48" fill="none">
          <rect x="5" y="5" width="38" height="38" rx="8" fill="#18BCF2" />
          <path
            d="M24 11 10 24h4v13h20V24h4L24 11Z"
            fill="#FFFFFF"
          />
          <path
            d="M24 37V22m0 10-5-5m5 2 5-5m-5-2v-3"
            stroke="#18BCF2"
            strokeWidth="2.1"
            strokeLinecap="round"
          />
          <circle cx="24" cy="18.5" r="2" fill="#18BCF2" />
          <circle cx="18.5" cy="26.5" r="1.9" fill="#18BCF2" />
          <circle cx="29.5" cy="23.5" r="1.9" fill="#18BCF2" />
        </svg>
      );

    case 'youtube':
      return (
        <svg width={size} height={size} viewBox="0 0 48 48" fill="none">
          <rect x="4" y="10" width="40" height="28" rx="8" fill="#FF0000" />
          <polygon points="20,17.5 32,24 20,30.5" fill="#FFFFFF" />
        </svg>
      );

    case 'gemini':
    case 'sparkles':
      return (
        <svg width={size} height={size} viewBox="0 0 48 48" fill="none">
          <defs>
            <linearGradient id={`${uid}-gem`} x1="8" y1="40" x2="40" y2="8" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#FBBC04" />
              <stop offset="35%" stopColor="#EA4335" />
              <stop offset="70%" stopColor="#4285F4" />
              <stop offset="100%" stopColor="#34A853" />
            </linearGradient>
          </defs>
          <path
            d="M24 5c2.2 10.6 8.4 16.8 19 19-10.6 2.2-16.8 8.4-19 19-2.2-10.6-8.4-16.8-19-19 10.6-2.2 16.8-8.4 19-19Z"
            fill={`url(#${uid}-gem)`}
          />
        </svg>
      );

    case 'chatgpt':
      return (
        <svg width={size} height={size} viewBox="0 0 48 48" fill="none">
          <rect x="5" y="5" width="38" height="38" rx="10" fill="#10A37F" />
          <circle cx="24" cy="24" r="11" stroke="#FFFFFF" strokeWidth="2.8" />
          <path d="M24 13v22M14.5 18.5l19 11M33.5 18.5l-19 11" stroke="#FFFFFF" strokeWidth="2.4" strokeLinecap="round" />
        </svg>
      );

    case 'claude':
      return (
        <svg width={size} height={size} viewBox="0 0 48 48" fill="none">
          <rect x="5" y="5" width="38" height="38" rx="10" fill="#D97757" />
          <path
            d="M24 11v26M11 24h26M14.8 14.8l18.4 18.4M33.2 14.8 14.8 33.2"
            stroke="#FFFFFF"
            strokeWidth="3.2"
            strokeLinecap="round"
          />
        </svg>
      );

    case 'slack':
      return (
        <svg width={size} height={size} viewBox="0 0 48 48" fill="none">
          <rect x="5" y="5" width="38" height="38" rx="10" fill="#4A154B" />
          <rect x="19" y="12" width="4" height="10" rx="2" fill="#36C5F0" />
          <rect x="25" y="19" width="10" height="4" rx="2" fill="#2EB67D" />
          <rect x="25" y="26" width="4" height="10" rx="2" fill="#ECB22E" />
          <rect x="13" y="25" width="10" height="4" rx="2" fill="#E01E5A" />
        </svg>
      );

    case 'reddit':
      return (
        <svg width={size} height={size} viewBox="0 0 48 48" fill="none">
          <circle cx="24" cy="24" r="20" fill="#FF4500" />
          <ellipse cx="24" cy="27" rx="11.5" ry="8.5" fill="#FFFFFF" />
          <circle cx="19.5" cy="26" r="2" fill="#FF4500" />
          <circle cx="28.5" cy="26" r="2" fill="#FF4500" />
          <path d="M24 18.5 26.5 12l5.5 1.5" stroke="#FFFFFF" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
          <circle cx="33" cy="14" r="2.2" fill="#FFFFFF" />
        </svg>
      );

    case 'music':
      return (
        <svg width={size} height={size} viewBox="0 0 48 48" fill="none">
          <circle cx="24" cy="24" r="20" fill="#1DB954" />
          <path
            d="M14.5 19.5c6-1.8 14-1.5 19.5 1.2M16 25c5-1.4 11.5-1.1 16 1.1M17.5 30.2c4-1 9.2-.8 12.8.9"
            stroke="#111317"
            strokeWidth="2.8"
            strokeLinecap="round"
          />
        </svg>
      );

    case 'github':
      return (
        <svg width={size} height={size} viewBox="0 0 48 48" fill="none">
          <circle cx="24" cy="24" r="20" fill="#24292F" />
          <path
            d="M24 11c-7.2 0-13 5.8-13 13 0 5.7 3.7 10.6 8.9 12.3.7.1.9-.3.9-.6v-2.3c-3.6.8-4.4-1.7-4.4-1.7-.6-1.5-1.4-1.9-1.4-1.9-1.2-.8.1-.8.1-.8 1.3.1 2 1.3 2 1.3 1.2 2 3 1.4 3.8 1.1.1-.8.5-1.4.8-1.7-2.9-.3-5.9-1.4-5.9-6.4 0-1.4.5-2.6 1.3-3.5-.1-.3-.6-1.7.1-3.5 0 0 1.1-.3 3.6 1.3a12.5 12.5 0 0 1 6.5 0c2.5-1.7 3.6-1.3 3.6-1.3.7 1.8.3 3.2.1 3.5.8.9 1.3 2.1 1.3 3.5 0 5-3 6.1-5.9 6.4.5.4.9 1.2.9 2.4v3.6c0 .3.2.8.9.6 5.2-1.7 8.9-6.6 8.9-12.3 0-7.2-5.8-13-13-13Z"
            fill="#FFFFFF"
          />
        </svg>
      );

    case 'microsoft-365':
      return (
        <svg width={size} height={size} viewBox="0 0 48 48" fill="none">
          <rect x="5" y="5" width="38" height="38" rx="10" fill={accentColor || '#0078D4'} />
          <rect x="13" y="13" width="9.5" height="9.5" rx="1.8" fill="#FFFFFF" />
          <rect x="25.5" y="13" width="9.5" height="9.5" rx="1.8" fill="#FFFFFF" fillOpacity="0.88" />
          <rect x="13" y="25.5" width="9.5" height="9.5" rx="1.8" fill="#FFFFFF" fillOpacity="0.88" />
          <rect x="25.5" y="25.5" width="9.5" height="9.5" rx="1.8" fill="#FFFFFF" fillOpacity="0.72" />
        </svg>
      );

    case 'admin':
      return (
        <svg width={size} height={size} viewBox="0 0 48 48" fill="none">
          <rect x="5" y="5" width="38" height="38" rx="10" fill={accentColor || '#2563EB'} />
          <path
            d="M24 11 13 15.6v8.2c0 6.8 4.6 12.7 11 14.9 6.4-2.2 11-8.1 11-14.9v-8.2L24 11Z"
            fill="#FFFFFF"
            fillOpacity="0.96"
          />
          <circle cx="24" cy="23.5" r="4.2" stroke={accentColor || '#2563EB'} strokeWidth="2.4" />
          <path
            d="M24 17v2.3M24 27.7V30M17.5 23.5h2.3M28.2 23.5h2.3"
            stroke={accentColor || '#2563EB'}
            strokeWidth="2.2"
            strokeLinecap="round"
          />
        </svg>
      );

    case 'mail':
      return (
        <svg width={size} height={size} viewBox="0 0 48 48" fill="none">
          <rect x="5" y="9" width="38" height="30" rx="7" fill={accentColor} />
          <path d="M9 14l15 11 15-11" stroke="#FFFFFF" strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );

    case 'cloud':
      return (
        <svg width={size} height={size} viewBox="0 0 48 48" fill="none">
          <rect x="5" y="5" width="38" height="38" rx="10" fill="#0082C9" />
          <circle cx="24" cy="24" r="6" stroke="#FFFFFF" strokeWidth="3" />
          <circle cx="13.5" cy="24" r="3.5" stroke="#FFFFFF" strokeWidth="2.6" />
          <circle cx="34.5" cy="24" r="3.5" stroke="#FFFFFF" strokeWidth="2.6" />
        </svg>
      );

    case 'play':
      return (
        <svg width={size} height={size} viewBox="0 0 48 48" fill="none">
          <rect x="5" y="5" width="38" height="38" rx="10" fill={accentColor} />
          <polygon points="19,15 34,24 19,33" fill="#FFFFFF" />
        </svg>
      );

    case 'server':
      return (
        <svg width={size} height={size} viewBox="0 0 48 48" fill="none">
          <rect x="5" y="5" width="38" height="38" rx="10" fill={accentColor} />
          <rect x="12" y="13" width="24" height="9" rx="2.5" fill="#FFFFFF" />
          <rect x="12" y="26" width="24" height="9" rx="2.5" fill="#FFFFFF" fillOpacity="0.88" />
          <circle cx="17" cy="17.5" r="1.8" fill={accentColor} />
          <circle cx="17" cy="30.5" r="1.8" fill={accentColor} />
          <rect x="23" y="16.5" width="9" height="2" rx="1" fill={accentColor} />
          <rect x="23" y="29.5" width="9" height="2" rx="1" fill={accentColor} />
        </svg>
      );

    case 'drive':
      return (
        <svg width={size} height={size} viewBox="0 0 48 48" fill="none">
          <path d="M18 8h12l12 21-6 10H12L6 29 18 8Z" fill="#0F9D58" />
          <path d="M18 8h12l12 21H30L18 8Z" fill="#FBBC04" />
          <path d="M6 29h36l-6 10H12L6 29Z" fill="#4285F4" />
        </svg>
      );

    case 'notion':
      return (
        <svg width={size} height={size} viewBox="0 0 48 48" fill="none">
          <rect x="5" y="5" width="38" height="38" rx="10" fill="#F8FAFC" />
          <path
            d="M16 34V14h4.2l11.8 14.3V14h4v20h-4.1L20 19.6V34h-4Z"
            fill="#111317"
          />
        </svg>
      );

    case 'instagram':
      return (
        <svg width={size} height={size} viewBox="0 0 48 48" fill="none">
          <defs>
            <linearGradient id={`${uid}-ig`} x1="6" y1="42" x2="42" y2="6" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#FCAF45" />
              <stop offset="45%" stopColor="#E1306C" />
              <stop offset="100%" stopColor="#5851DB" />
            </linearGradient>
          </defs>
          <rect x="5" y="5" width="38" height="38" rx="11" fill={`url(#${uid}-ig)`} />
          <rect x="13" y="13" width="22" height="22" rx="6.5" stroke="#FFFFFF" strokeWidth="2.8" />
          <circle cx="24" cy="24" r="5.2" stroke="#FFFFFF" strokeWidth="2.8" />
          <circle cx="30.5" cy="17.5" r="1.6" fill="#FFFFFF" />
        </svg>
      );

    case 'linkedin':
      return (
        <svg width={size} height={size} viewBox="0 0 48 48" fill="none">
          <rect x="5" y="5" width="38" height="38" rx="9" fill="#0A66C2" />
          <circle cx="15.5" cy="15.5" r="2.6" fill="#FFFFFF" />
          <rect x="13.2" y="20.5" width="4.6" height="14.5" rx="1" fill="#FFFFFF" />
          <path
            d="M22 20.5h4.3v2.1c.9-1.4 2.5-2.5 4.8-2.5 3.8 0 5.9 2.3 5.9 6.5V35h-4.6v-7.5c0-2-.8-3.3-2.6-3.3-1.8 0-3.2 1.2-3.2 3.4V35H22V20.5Z"
            fill="#FFFFFF"
          />
        </svg>
      );

    case 'netflix':
      return (
        <svg width={size} height={size} viewBox="0 0 48 48" fill="none">
          <rect x="5" y="5" width="38" height="38" rx="9" fill="#141414" stroke="rgba(255,255,255,0.12)" />
          <path d="M15 36V12h5.2l7.6 17.5V12H33v24h-5.2L20.2 18.5V36H15Z" fill="#E50914" />
        </svg>
      );

    case 'twitch':
      return (
        <svg width={size} height={size} viewBox="0 0 48 48" fill="none">
          <rect x="5" y="5" width="38" height="38" rx="10" fill="#9146FF" />
          <path d="M14 12h22v15l-5 5h-6l-4 4v-4h-7V12Z" fill="#FFFFFF" />
          <rect x="21" y="17" width="3" height="7" rx="1" fill="#9146FF" />
          <rect x="28" y="17" width="3" height="7" rx="1" fill="#9146FF" />
        </svg>
      );

    case 'bitwarden':
      return (
        <svg width={size} height={size} viewBox="0 0 48 48" fill="none">
          <rect x="4" y="4" width="40" height="40" rx="11" fill="#175DDC" />
          <path
            d="M24 11 13 15.2v9.1c0 7.1 4.7 13.4 11 15.7 6.3-2.3 11-8.6 11-15.7v-9.1L24 11Z"
            fill="#FFFFFF"
          />
          <path
            d="M24 14.3v22.2c4.4-2 7.7-6.9 7.7-12.2v-6.9L24 14.3Z"
            fill="#175DDC"
          />
        </svg>
      );

    default: {
      const initial = name?.trim()?.charAt(0)?.toUpperCase();
      if (initial && /[A-Z0-9]/.test(initial) && iconKey === 'globe') {
        return (
          <svg width={size} height={size} viewBox="0 0 48 48" fill="none">
            <rect x="4" y="4" width="40" height="40" rx="11" fill={accentColor} />
            <text
              x="24"
              y="32"
              textAnchor="middle"
              fill="#FFFFFF"
              fontSize="22"
              fontWeight="700"
              fontFamily="Inter, -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif"
            >
              {initial}
            </text>
          </svg>
        );
      }
      return (
        <svg width={size} height={size} viewBox="0 0 48 48" fill="none">
          <circle cx="24" cy="24" r="18" stroke="#0EA5E9" strokeWidth="3.2" />
          <ellipse cx="24" cy="24" rx="8.5" ry="18" stroke="#0EA5E9" strokeWidth="3" />
          <path d="M7.5 18h33M7.5 30h33" stroke="#0EA5E9" strokeWidth="3" />
        </svg>
      );
    }
  }
};
