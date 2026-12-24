export function HarborMark({ size = 16 }: { readonly size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      fill="none"
      aria-hidden="true"
    >
      <circle cx="16" cy="7.5" r="2.8" fill="var(--accent)" />
      <path d="M16 10.5V25.5" stroke="currentColor" strokeWidth="2.8" strokeLinecap="round" />
      <path d="M10.5 14.5H21.5" stroke="currentColor" strokeWidth="2.8" strokeLinecap="round" />
      <path
        d="M7 18.5C7 22.8 11 25.5 16 25.5C21 25.5 25 22.8 25 18.5"
        stroke="currentColor"
        strokeWidth="2.8"
        strokeLinecap="round"
      />
      <path
        d="M5.5 20L7.2 18L9.2 19.6M26.5 20L24.8 18L22.8 19.6"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}
