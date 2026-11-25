import React from 'react';

interface Props {
  iconKey: string;
  accentColor?: string;
  faviconUrl?: string;
  size?: number;
}

export const ServiceIcon: React.FC<Props> = ({ iconKey, accentColor = '#eef2f7', faviconUrl, size = 18 }) => {
  if (iconKey === 'globe' && faviconUrl) {
    return <img src={faviconUrl} alt="" width={size} height={size} />;
  }

  const common = {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: accentColor,
    strokeWidth: 2,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
  };

  switch (iconKey) {
    case 'whatsapp':
      return (
        <svg {...common}>
          <path d="M21 11.5a8.5 8.5 0 0 1-12.5 7.5L3 20.5l1.6-5.2A8.5 8.5 0 1 1 21 11.5Z" />
          <path d="M9.5 9.2c.3 1.8 1.9 3.6 3.8 4.2l1.2-.8 1.6.9-.4 1.3c-.9.5-2.6.2-4.6-1.4-2-1.5-2.9-3.4-2.7-4.5l1.1-.7Z" />
        </svg>
      );
    case 'telegram':
      return (
        <svg {...common}>
          <path d="M21 4 3 11l6.5 2.4L18 7l-6.2 8.2V20l3.2-2.7 3.7 2.2L21 4Z" />
        </svg>
      );
    case 'sms':
      return (
        <svg {...common}>
          <path d="M21 14a3 3 0 0 1-3 3H8l-5 4V6a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3v8Z" />
          <path d="M8 9h8M8 13h5" />
        </svg>
      );
    case 'discord':
      return (
        <svg {...common}>
          <path d="M8 8.5c2.5-.8 5.5-.8 8 0" />
          <path d="M5.5 7.5C4 11 4 14.5 5 17.5c1.8 1.2 3.5 1.5 4.5 1.5l1-1.8M18.5 7.5c1.5 3.5 1.5 7 .5 10-1.8 1.2-3.5 1.5-4.5 1.5l-1-1.8" />
          <circle cx="9.5" cy="13" r="1" fill={accentColor} />
          <circle cx="14.5" cy="13" r="1" fill={accentColor} />
        </svg>
      );
    case 'gmail':
    case 'mail':
      return (
        <svg {...common}>
          <rect x="3" y="5" width="18" height="14" rx="2.5" />
          <path d="m4 7 8 6 8-6" />
        </svg>
      );
    case 'calendar':
      return (
        <svg {...common}>
          <rect x="3" y="5" width="18" height="16" rx="2.5" />
          <path d="M16 3v4M8 3v4M3 10h18" />
          <path d="M8 14h3v3H8z" fill={accentColor} stroke="none" />
        </svg>
      );
    case 'x':
      return (
        <svg {...common}>
          <path d="M4 4l16 16M20 4 4 20" />
        </svg>
      );
    case 'home-assistant':
      return (
        <svg {...common}>
          <path d="M3 11.5 12 4l9 7.5" />
          <path d="M5.5 10.5V20h13v-9.5" />
          <circle cx="12" cy="14" r="1.5" fill={accentColor} />
          <path d="M12 15.5V20" />
        </svg>
      );
    case 'slack':
      return (
        <svg {...common}>
          <path d="M9 4v16M15 4v16M4 9h16M4 15h16" />
        </svg>
      );
    case 'reddit':
      return (
        <svg {...common}>
          <circle cx="12" cy="13.5" r="6.5" />
          <path d="M12 7 14 4l4 1" />
          <circle cx="9.5" cy="13" r="1" fill={accentColor} />
          <circle cx="14.5" cy="13" r="1" fill={accentColor} />
        </svg>
      );
    case 'youtube':
    case 'play':
      return (
        <svg {...common}>
          <rect x="3" y="6" width="18" height="12" rx="3" />
          <polygon points="10,9.5 15.5,12 10,14.5" fill={accentColor} stroke="none" />
        </svg>
      );
    case 'music':
      return (
        <svg {...common}>
          <path d="M9 18V6l11-2v12" />
          <circle cx="6.5" cy="18" r="2.5" />
          <circle cx="17.5" cy="16" r="2.5" />
        </svg>
      );
    case 'sparkles':
      return (
        <svg {...common}>
          <path d="m12 3 2.2 6.8L21 12l-6.8 2.2L12 21l-2.2-6.8L3 12l6.8-2.2L12 3Z" />
        </svg>
      );
    case 'github':
      return (
        <svg {...common}>
          <path d="M9 19c-4 1.2-4-2-6-2.5M15 21v-3.5c0-1 .1-1.4-.5-2 2.8-.3 5.5-1.4 5.5-6a4.6 4.6 0 0 0-1.3-3.2 4.2 4.2 0 0 0-.1-3.2s-1.1-.3-3.5 1.3a12.3 12.3 0 0 0-6.2 0C6.5 2.8 5.4 3.1 5.4 3.1a4.2 4.2 0 0 0-.1 3.2A4.6 4.6 0 0 0 4 9.5c0 4.6 2.7 5.7 5.5 6-.6.6-.6 1.2-.5 2V21" />
        </svg>
      );
    case 'cloud':
      return (
        <svg {...common}>
          <path d="M6.5 19h11a4 4 0 0 0 .5-8 5.5 5.5 0 0 0-10.7-1.5A3.5 3.5 0 0 0 6.5 19Z" />
        </svg>
      );
    default:
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="9" />
          <path d="M3.6 9h16.8M3.6 15h16.8M12 3a13 13 0 0 1 0 18M12 3a13 13 0 0 0 0 18" />
        </svg>
      );
  }
};
