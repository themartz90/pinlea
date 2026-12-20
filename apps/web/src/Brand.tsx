export function Brand({ wordmark = true }: { wordmark?: boolean }) {
  return <span className="brand">
    <svg className="brand-mark" viewBox="0 0 64 64" fill="none" aria-hidden="true">
      <path d="M16 6H48C53.5228 6 58 10.4772 58 16V33C58 46.8071 46.8071 58 33 58H16C10.4772 58 6 53.5228 6 48V16C6 10.4772 10.4772 6 16 6Z" fill="var(--brand-fill)" />
      <path d="M35 58C35 45.2975 45.2975 35 58 35C58 47.7025 47.7025 58 35 58Z" fill="var(--brand-fold)" />
      <circle cx="32" cy="17.5" r="5" fill="var(--brand-pin)" />
      <rect x="18" y="29" width="22" height="4.4" rx="2.2" fill="var(--brand-line)" />
      <rect x="18" y="38" width="14" height="4.4" rx="2.2" fill="var(--brand-line)" opacity="0.78" />
    </svg>
    {wordmark && <span className="wordmark">Pinlea</span>}
  </span>
}
