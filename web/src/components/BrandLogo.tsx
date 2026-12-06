import { useId } from 'react';
import type { AppIconId } from '../../../shared/types';
import { cn } from '../lib/cn';
import { useSettings } from '../settings';

const M_PATH =
  'M13 20 C13.4 17.8 15.2 16.5 17.5 16.5 H20.8 C22.5 16.5 23.9 17.4 24.8 18.8 L32 30.2 L39.2 18.8 C40.1 17.4 41.5 16.5 43.2 16.5 H46.8 C49.1 16.5 51 18.4 51 20.7 V45.8 C51 48.1 49.1 50 46.8 50 H42.2 C39.9 50 38.2 48.1 38.4 45.8 L39.3 35.4 L33.8 43.9 C33 45.2 31 45.2 30.2 43.9 L22.5 32 L20.4 46.1 C20.1 48.3 18.2 50 16 50 H12.8 C10.3 50 8.5 47.8 8.9 45.3 L13 20 Z';

const M_STAR_PATH =
  'M52 7 C52.6 10.6 53.6 11.6 57.2 12.2 C53.6 12.8 52.6 13.8 52 17.4 C51.4 13.8 50.4 12.8 46.8 12.2 C50.4 11.6 51.4 10.6 52 7 Z';

export function BrandLogo({
  size = 18,
  iconId,
  className,
}: {
  size?: number;
  iconId?: AppIconId;
  className?: string;
}) {
  const { settings } = useSettings();
  const activeId: AppIconId = iconId ?? settings.appIcon ?? 'noir';
  const uid = useId();

  if (activeId === 'ivory') {
    const bgId = `${uid}-ivory-bg`;
    return (
      <svg viewBox="0 0 64 64" width={size} height={size} fill="none" className={cn('shrink-0', className)} aria-hidden="true">
        <defs>
          <linearGradient id={bgId} x1="0" y1="0" x2="64" y2="64" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#FFFFFF" />
            <stop offset="100%" stopColor="#F1F2F6" />
          </linearGradient>
        </defs>
        <rect width="64" height="64" rx="15.5" fill={`url(#${bgId})`} />
        <rect x="0.75" y="0.75" width="62.5" height="62.5" rx="14.75" stroke="#0F172A" strokeOpacity="0.12" strokeWidth="1.5" />
        <path d={M_STAR_PATH} fill="#F05128" />
        <path d={M_PATH} fill="#111318" />
        <rect x="40.5" y="43.5" width="8.2" height="3.4" rx="1.4" fill="#F05128" />
      </svg>
    );
  }

  if (activeId === 'coral') {
    const bgId = `${uid}-coral-bg`;
    return (
      <svg viewBox="0 0 64 64" width={size} height={size} fill="none" className={cn('shrink-0', className)} aria-hidden="true">
        <defs>
          <linearGradient id={bgId} x1="0" y1="0" x2="64" y2="64" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#EE542B" />
            <stop offset="100%" stopColor="#D13815" />
          </linearGradient>
        </defs>
        <rect width="64" height="64" rx="15.5" fill={`url(#${bgId})`} />
        <rect x="0.75" y="0.75" width="62.5" height="62.5" rx="14.75" stroke="white" strokeOpacity="0.16" strokeWidth="1.5" />
        <path d={M_STAR_PATH} fill="#FFFFFF" fillOpacity="0.95" />
        <path d={M_PATH} fill="#FFFFFF" />
        <rect x="40.5" y="43.5" width="8.2" height="3.4" rx="1.4" fill="#D93D19" />
      </svg>
    );
  }

  if (activeId === 'pop') {
    const clipId = `${uid}-pop-clip`;
    const showHalftone = size >= 28;
    return (
      <svg viewBox="0 0 64 64" width={size} height={size} fill="none" className={cn('shrink-0', className)} aria-hidden="true">
        <defs>
          <clipPath id={clipId}>
            <rect width="64" height="64" rx="15" />
          </clipPath>
        </defs>
        <g clipPath={`url(#${clipId})`}>
          <rect width="64" height="64" fill="#DC3C16" />
          <path d="M-2 23 C12 22 26 42 30 66 H-2 Z" fill="#0D5B6C" />
          <path d="M66 28 C58 36 52 44 48 56 H66 Z" fill="#0D5B6C" />
          <path d="M-2 -2 H34 C28 11 15 21 -2 24 Z" fill="#EFD9B4" />
          <path d="M-2 49 C8 50 15 56 18 66 H-2 Z" fill="#EFD9B4" />
          <path d="M24 66 C32 48 48 38 66 39 V66 Z" fill="#F2B705" />
          {showHalftone && (
            <g fill="#0E2A36" opacity="0.55">
              <circle cx="8.5" cy="8" r="1.1" />
              <circle cx="14.5" cy="6.5" r="1.1" />
              <circle cx="20.5" cy="5" r="1.1" />
              <circle cx="7" cy="14" r="1.1" />
              <circle cx="13" cy="12.5" r="1.1" />
              <circle cx="19" cy="11" r="1.1" />
              <circle cx="43" cy="56" r="1.1" />
              <circle cx="49" cy="54.5" r="1.1" />
              <circle cx="55" cy="53" r="1.1" />
              <circle cx="48" cy="59.5" r="1.1" />
              <circle cx="54" cy="58" r="1.1" />
            </g>
          )}
          <path
            d="M53.5 4.5 C54.3 9.4 55.6 10.7 60.5 11.5 C55.6 12.3 54.3 13.6 53.5 18.5 C52.7 13.6 51.4 12.3 46.5 11.5 C51.4 10.7 52.7 9.4 53.5 4.5 Z"
            fill="#FFF9EA"
          />
          <path
            d="M13.3 20.7 C13.7 18.3 15.7 17 18.1 17 H21.6 C23.3 17 24.8 17.9 25.7 19.3 L32.8 31 L39.9 19.3 C40.8 17.9 42.3 17 44 17 H48 C50.4 17 52.3 18.9 52.3 21.3 V47.4 C52.3 49.8 50.4 51.7 48 51.7 H43 C40.6 51.7 38.8 49.7 39 47.3 L40 36.2 L34.6 45 C33.8 46.3 31.8 46.3 31 45 L23 32.8 L20.9 47.6 C20.6 49.9 18.6 51.7 16.3 51.7 H13 C10.4 51.7 8.5 49.4 8.9 46.8 L13.3 20.7 Z"
            fill="#0B1E28"
            opacity="0.18"
          />
          <path
            d="M12.5 19.5 C12.9 17.1 14.9 15.8 17.3 15.8 H20.8 C22.5 15.8 24 16.7 24.9 18.1 L32 29.8 L39.1 18.1 C40 16.7 41.5 15.8 43.2 15.8 H47.2 C49.6 15.8 51.5 17.7 51.5 20.1 V46.2 C51.5 48.6 49.6 50.5 47.2 50.5 H42.2 C39.8 50.5 38 48.5 38.2 46.1 L39.2 35 L33.8 43.8 C33 45.1 31 45.1 30.2 43.8 L22.2 31.6 L20.1 46.4 C19.8 48.7 17.8 50.5 15.5 50.5 H12.2 C9.6 50.5 7.7 48.2 8.1 45.6 L12.5 19.5 Z"
            fill="#FFF9EA"
          />
          <rect x="40.8" y="43.8" width="8.2" height="3.4" rx="1.4" fill="#DC3C16" />
        </g>
      </svg>
    );
  }

  // Default: Minimal Noir ('noir')
  const bgId = `${uid}-noir-bg`;
  return (
    <svg viewBox="0 0 64 64" width={size} height={size} fill="none" className={cn('shrink-0', className)} aria-hidden="true">
      <defs>
        <linearGradient id={bgId} x1="0" y1="0" x2="64" y2="64" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#1E2028" />
          <stop offset="100%" stopColor="#0D0F14" />
        </linearGradient>
      </defs>
      <rect width="64" height="64" rx="15.5" fill={`url(#${bgId})`} />
      <rect x="0.75" y="0.75" width="62.5" height="62.5" rx="14.75" stroke="white" strokeOpacity="0.11" strokeWidth="1.5" />
      <path d={M_STAR_PATH} fill="#F05128" />
      <path d={M_PATH} fill="#FAFAFA" />
      <rect x="40.5" y="43.5" width="8.2" height="3.4" rx="1.4" fill="#F05128" />
    </svg>
  );
}
