import { useId } from 'react';

export const ROOM_REACTIONS = ['🔥', '❤️', '👏', '🤯', '🎧', '😭', '💃', '⚡'] as const;
export const QUICK_ROOM_REACTIONS = ['🔥', '❤️', '👏', '🤯', '🎧', '⚡'] as const;

export const REACTION_LABELS: Record<string, [string, string]> = {
  '🔥': ['Огонь', 'Fire'],
  '❤️': ['Сердце', 'Love'],
  '👏': ['Аплодисменты', 'Clap'],
  '🤯': ['Разрыв', 'Mind blown'],
  '🎧': ['Качает', 'Vibing'],
  '😭': ['До слёз', 'Emotional'],
  '💃': ['Танцы', 'Dance'],
  '⚡': ['Мощно', 'Electric'],
};

interface Props {
  emoji: string;
  size?: number;
  className?: string;
}

/** OS-independent glossy studio vector artwork for Listen Together reactions. */
export function RoomReactionIcon({ emoji, size = 20, className }: Props) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const cls = className ? `room-rx-icon ${className}` : 'room-rx-icon';
  const svgProps = {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    className: cls,
    'aria-hidden': true as const,
  };

  switch (emoji) {
    case '🔥':
      return (
        <svg {...svgProps}>
          <defs>
            <linearGradient id={`${uid}-fo`} x1="12" y1="2" x2="12" y2="22" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#FFE169" />
              <stop offset="42%" stopColor="#FF7A2F" />
              <stop offset="100%" stopColor="#E62E2D" />
            </linearGradient>
            <linearGradient id={`${uid}-fi`} x1="12" y1="9" x2="12" y2="21.5" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#FFF7C2" />
              <stop offset="55%" stopColor="#FFB636" />
              <stop offset="100%" stopColor="#FF5B2E" />
            </linearGradient>
          </defs>
          <path
            d="M12.6 2.1C12.9 5.5 16.4 7.7 17.9 10.9C19.2 13.7 18.6 17.6 15.8 19.9C13.6 21.8 10.1 22.1 7.6 20.1C4.9 18 4.4 13.9 6 10.6C6.5 9.6 7.3 8.6 7.7 7.6C8.1 9.1 9.2 9.9 10.1 9.4C9.5 6.9 10.5 4.2 12.6 2.1Z"
            fill={`url(#${uid}-fo)`}
          />
          <path
            d="M12.3 9.4C13.7 11.4 15.6 12.8 15.7 15.5C15.8 18.1 13.9 20.3 11.7 20.4C9.6 20.5 8 18.7 8.1 16.3C8.2 14.3 9.5 13 10.4 11.9C11.2 11 11.9 10.3 12.3 9.4Z"
            fill={`url(#${uid}-fi)`}
          />
          <ellipse cx="11.6" cy="17.2" rx="1.6" ry="2.2" fill="#FFFBE6" fillOpacity="0.82" />
        </svg>
      );

    case '❤️':
      return (
        <svg {...svgProps}>
          <defs>
            <linearGradient id={`${uid}-hr`} x1="6" y1="4" x2="18" y2="21" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#FF7A99" />
              <stop offset="45%" stopColor="#F82B5E" />
              <stop offset="100%" stopColor="#B80F3E" />
            </linearGradient>
            <radialGradient id={`${uid}-hs`} cx="0" cy="0" r="1" gradientUnits="userSpaceOnUse" gradientTransform="translate(8.5 8) rotate(50) scale(7)">
              <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.58" />
              <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0" />
            </radialGradient>
          </defs>
          <path
            d="M12 20.7C11.6 20.7 3.2 15.3 2.5 9.3C2 5.4 5 2.9 8.2 3.2C10.1 3.4 11.4 4.5 12 5.7C12.6 4.5 13.9 3.4 15.8 3.2C19 2.9 22 5.4 21.5 9.3C20.8 15.3 12.4 20.7 12 20.7Z"
            fill={`url(#${uid}-hr)`}
          />
          <path
            d="M12 20.7C11.6 20.7 3.2 15.3 2.5 9.3C2 5.4 5 2.9 8.2 3.2C10.1 3.4 11.4 4.5 12 5.7C12.6 4.5 13.9 3.4 15.8 3.2C19 2.9 22 5.4 21.5 9.3C20.8 15.3 12.4 20.7 12 20.7Z"
            fill={`url(#${uid}-hs)`}
          />
          <ellipse cx="7.6" cy="7.5" rx="2.1" ry="1.15" transform="rotate(-32 7.6 7.5)" fill="#FFE6EE" fillOpacity="0.6" />
        </svg>
      );

    case '👏':
      return (
        <svg {...svgProps}>
          <defs>
            <linearGradient id={`${uid}-c1`} x1="6" y1="6" x2="15" y2="21" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#FFE194" />
              <stop offset="100%" stopColor="#F59E2D" />
            </linearGradient>
            <linearGradient id={`${uid}-c2`} x1="10" y1="7" x2="19" y2="21" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#FFD36E" />
              <stop offset="100%" stopColor="#E38219" />
            </linearGradient>
          </defs>
          <path d="M5.2 4.8L3.4 3.4M8.7 3.4L8.2 1.6M13 3.9L14.2 2.2" stroke="#FFD66E" strokeWidth="1.7" strokeLinecap="round" />
          <path
            d="M7.7 7.1C8.3 6.3 9.5 6.4 10 7.3L12.7 11.7L11 4.9C10.8 4 11.8 3.3 12.5 3.9L16 8.3C17.5 10.3 17.5 13.8 15.4 16.4C13.5 18.7 10.2 19.3 7.9 17.5C5.9 15.9 5.3 13 6.4 10.3L7.7 7.1Z"
            fill={`url(#${uid}-c2)`}
          />
          <path
            d="M4.6 10.4C4.2 9.5 5.2 8.7 6 9.3L8.2 11.1L7.2 6.8C7 5.9 8.1 5.3 8.8 6L12.9 11.1C14.7 13.3 14.4 16.7 12.2 18.7C10.1 20.6 6.8 20.4 4.9 18.3C3.3 16.5 3.1 13.6 4.6 10.4Z"
            fill={`url(#${uid}-c1)`}
            stroke="#9B4D09"
            strokeOpacity="0.25"
            strokeWidth="0.7"
          />
        </svg>
      );

    case '🤯':
      return (
        <svg {...svgProps}>
          <defs>
            <linearGradient id={`${uid}-mf`} x1="12" y1="8" x2="12" y2="22" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#FFE17D" />
              <stop offset="100%" stopColor="#F59F28" />
            </linearGradient>
            <linearGradient id={`${uid}-mc`} x1="5" y1="2" x2="19" y2="11" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#FF7A59" />
              <stop offset="52%" stopColor="#FF4F87" />
              <stop offset="100%" stopColor="#9B6DFF" />
            </linearGradient>
          </defs>
          <path
            d="M4.8 9.2C3.9 7.8 5.1 5.8 6.8 6.1C7.3 4.1 9.8 3.2 11.4 4.5C12.6 2.8 15.4 3.2 16 5.3C17.8 4.8 19.6 6.4 18.8 8.2C20.2 9.1 19.8 11.1 18.1 11.4H5.8C4.4 11.2 4 9.9 4.8 9.2Z"
            fill={`url(#${uid}-mc)`}
          />
          <circle cx="4.5" cy="4.2" r="1" fill="#FFE07D" />
          <circle cx="19.8" cy="4.4" r="1.1" fill="#7BF5BE" />
          <path
            d="M5.2 11.2C5.2 11.2 8.2 12.1 12 12.1C15.8 12.1 18.8 11.2 18.8 11.2C19.4 12.2 19.7 13.4 19.7 14.6C19.7 18.8 16.3 22 12 22C7.7 22 4.3 18.8 4.3 14.6C4.3 13.4 4.6 12.2 5.2 11.2Z"
            fill={`url(#${uid}-mf)`}
          />
          <circle cx="9.2" cy="14.7" r="1.15" fill="#2A1C12" />
          <circle cx="14.8" cy="14.7" r="1.15" fill="#2A1C12" />
          <ellipse cx="12" cy="18.3" rx="2.1" ry="1.8" fill="#5D2418" />
        </svg>
      );

    case '🎧':
      return (
        <svg {...svgProps}>
          <defs>
            <linearGradient id={`${uid}-hb`} x1="4" y1="3" x2="20" y2="18" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#DDE6F0" />
              <stop offset="50%" stopColor="#8292A6" />
              <stop offset="100%" stopColor="#3B4554" />
            </linearGradient>
            <linearGradient id={`${uid}-hc`} x1="4" y1="12" x2="10" y2="21" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#6FF2B3" />
              <stop offset="100%" stopColor="#1EA86E" />
            </linearGradient>
          </defs>
          <path
            d="M4.5 14.5V12C4.5 7.86 7.86 4.5 12 4.5C16.14 4.5 19.5 7.86 19.5 12V14.5"
            stroke={`url(#${uid}-hb)`}
            strokeWidth="2.6"
            strokeLinecap="round"
          />
          <path
            d="M7.5 6.8C8.9 5.9 10.4 5.5 12 5.5C13.6 5.5 15.1 5.9 16.5 6.8"
            stroke="#FFFFFF"
            strokeOpacity="0.45"
            strokeWidth="1"
            strokeLinecap="round"
          />
          <rect x="2.5" y="12.2" width="4.8" height="8.2" rx="2.3" fill="#1F252D" stroke={`url(#${uid}-hc)`} strokeWidth="1.3" />
          <rect x="16.7" y="12.2" width="4.8" height="8.2" rx="2.3" fill="#1F252D" stroke={`url(#${uid}-hc)`} strokeWidth="1.3" />
          <rect x="3.9" y="14.1" width="1.8" height="4.4" rx="0.9" fill={`url(#${uid}-hc)`} />
          <rect x="18.3" y="14.1" width="1.8" height="4.4" rx="0.9" fill={`url(#${uid}-hc)`} />
        </svg>
      );

    case '😭':
      return (
        <svg {...svgProps}>
          <defs>
            <linearGradient id={`${uid}-cf`} x1="12" y1="2.5" x2="12" y2="21.5" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#FFE17D" />
              <stop offset="100%" stopColor="#F59F28" />
            </linearGradient>
            <linearGradient id={`${uid}-ct`} x1="8" y1="11" x2="8" y2="21" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#7CE7FF" />
              <stop offset="100%" stopColor="#2E96FF" />
            </linearGradient>
          </defs>
          <circle cx="12" cy="12" r="9.4" fill={`url(#${uid}-cf)`} />
          <rect x="6.5" y="11" width="2.8" height="9.4" rx="1.4" fill={`url(#${uid}-ct)`} />
          <rect x="14.7" y="11" width="2.8" height="9.4" rx="1.4" fill={`url(#${uid}-ct)`} />
          <path d="M6.4 9.5C7.3 10.4 8.7 10.4 9.6 9.5" stroke="#362214" strokeWidth="1.5" strokeLinecap="round" />
          <path d="M14.4 9.5C15.3 10.4 16.7 10.4 17.6 9.5" stroke="#362214" strokeWidth="1.5" strokeLinecap="round" />
          <path d="M9.4 16.6C10.1 14.8 13.9 14.8 14.6 16.6C14.8 17.4 14.1 18.1 13.2 18.1H10.8C9.9 18.1 9.2 17.4 9.4 16.6Z" fill="#63281C" />
        </svg>
      );

    case '💃':
      return (
        <svg {...svgProps}>
          <defs>
            <linearGradient id={`${uid}-dn`} x1="6" y1="3" x2="19" y2="22" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#FF89B0" />
              <stop offset="50%" stopColor="#FF3D77" />
              <stop offset="100%" stopColor="#9E24D6" />
            </linearGradient>
          </defs>
          <circle cx="13.2" cy="4.6" r="2.1" fill="#FFD1B3" />
          <path
            d="M11.6 7.8L7.2 5.4M14.6 8.3L18.4 6"
            stroke="#FFB099"
            strokeWidth="1.8"
            strokeLinecap="round"
          />
          <path
            d="M11.1 7.6H14.5L13.8 11.4L18.8 17.6C16.2 18.9 12.6 19 9.2 18.2L7.3 17.7L10.7 11.5L11.1 7.6Z"
            fill={`url(#${uid}-dn)`}
          />
          <path d="M10.4 18.4L9.3 21.8M14.3 18.4L16.2 21.6" stroke="#FFB099" strokeWidth="1.7" strokeLinecap="round" />
          <path d="M4.5 11.5C5.2 10.1 6.4 9.3 7.5 9" stroke="#FF7BA8" strokeWidth="1.4" strokeLinecap="round" />
          <circle cx="19.3" cy="11.2" r="1" fill="#FFE07D" />
          <circle cx="5.2" cy="15.3" r="0.9" fill="#7BF5BE" />
        </svg>
      );

    case '⚡':
      return (
        <svg {...svgProps}>
          <defs>
            <linearGradient id={`${uid}-el`} x1="8" y1="2" x2="16" y2="22" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#FFF49C" />
              <stop offset="45%" stopColor="#FFD038" />
              <stop offset="100%" stopColor="#FF7E1D" />
            </linearGradient>
          </defs>
          <path
            d="M13.6 2.2L5.3 12.7C4.9 13.2 5.3 13.9 5.9 13.9H11.1L9.6 21.4C9.5 22 10.3 22.3 10.7 21.8L18.8 11.2C19.2 10.7 18.8 10 18.2 10H13L14.5 2.6C14.6 2 13.9 1.7 13.6 2.2Z"
            fill={`url(#${uid}-el)`}
          />
          <path
            d="M13 4.7L8.1 11.4H12.2L11.3 17.5"
            stroke="#FFFCE0"
            strokeOpacity="0.65"
            strokeWidth="1.1"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );

    default:
      return (
        <span className={cls} style={{ fontSize: size, lineHeight: 1 }} aria-hidden="true">
          {emoji}
        </span>
      );
  }
}
