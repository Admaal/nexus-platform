/** Mascota del asistente: un robot amable. Decorativa: el nombre lo pone el control que la contiene. */
export function AssistantAvatar({ size = 40 }: { size?: number }) {
  return (
    <svg className="assistant-avatar" width={size} height={size} viewBox="0 0 64 64" aria-hidden="true" focusable="false">
      <line x1="32" y1="6" x2="32" y2="14" className="assistant-avatar__line" strokeWidth="3" strokeLinecap="round" />
      <circle cx="32" cy="6" r="4" className="assistant-avatar__accent" />
      <rect x="6" y="28" width="6" height="14" rx="3" className="assistant-avatar__head" />
      <rect x="52" y="28" width="6" height="14" rx="3" className="assistant-avatar__head" />
      <rect x="10" y="14" width="44" height="40" rx="14" className="assistant-avatar__head" />
      <rect x="16" y="22" width="32" height="22" rx="10" className="assistant-avatar__visor" />
      <circle cx="25" cy="31" r="3.5" className="assistant-avatar__accent" />
      <circle cx="39" cy="31" r="3.5" className="assistant-avatar__accent" />
      <path d="M26 38q6 4 12 0" fill="none" className="assistant-avatar__line-accent" strokeWidth="2.5" strokeLinecap="round" />
    </svg>
  );
}
