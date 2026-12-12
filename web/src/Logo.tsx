// The TeXjam logo: a page with two braces, one orange and one ink, as if
// two people each wrote one half of the pair. The same drawing is in
// web/src/favicon.svg for the browser tab; change both together.

const BRACE =
  'M20.5 6C17 6 16 7.5 16 10.5V13.2C16 15 14.8 16 11.5 16C14.8 16 16 17 16 18.8V21.5C16 24.5 17 26 20.5 26'

export function Logo({ size = 26 }: { size?: number }) {
  return (
    <svg className="logo-mark" width={size} height={size} viewBox="0 0 32 32" aria-hidden="true">
      <rect width="32" height="32" rx="8" fill="#f97316" />
      <path d="M6 5H20L26 11V27H6Z" fill="#ffffff" />
      <path d="M20 5V11H26Z" fill="#ffd2b3" />
      <g fill="none" strokeWidth="5.2" strokeLinecap="round" strokeLinejoin="round">
        <path d={BRACE} stroke="#ea580c" transform="translate(11 17) scale(0.46) translate(-16 -16)" />
        <path d={BRACE} stroke="#1e293b" transform="translate(21 17) scale(-0.46 0.46) translate(-16 -16)" />
      </g>
    </svg>
  )
}
