const Line = ({ size = 20, width = 2, children }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={width} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{children}</svg>
);
const Solid = ({ size = 16, d }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d={d} /></svg>
);

export const HomeIcon = () => <Line><path d="M3 11l9-7 9 7v9a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1z" /></Line>;
export const ScreenIcon = () => <Line><path d="M3 5h18v12H3zM8 21h8M12 17v4" /></Line>;
export const VoiceIcon = () => <Line><rect x="9" y="3" width="6" height="11" rx="3" /><path d="M5 11a7 7 0 0 0 14 0M12 18v3" /></Line>;
export const MailIcon = () => <Line size={28}><rect x="3" y="5" width="18" height="14" rx="2" /><path d="M3 7l9 6 9-6" /></Line>;
export const ArrowIcon = ({ back }) => <Line width={2.4}><path d={back ? 'M19 12H5M11 6l-6 6 6 6' : 'M5 12h14M13 6l6 6-6 6'} /></Line>;
export const PlusIcon = () => <Line size={26} width={2.4}><path d="M12 5v14M5 12h14" /></Line>;
export const PlayIcon = ({ size }) => <Solid size={size} d="M7 4l13 8-13 8z" />;
export const PauseIcon = ({ size }) => <Solid size={size} d="M6 4h4v16H6zM14 4h4v16h-4z" />;

export const GoogleIcon = () => (
  <svg width="20" height="20" viewBox="0 0 48 48" aria-hidden="true">
    <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
    <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
    <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
    <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
  </svg>
);

/** The three lights: red for listening, amber for thinking, green for answering. */
export function Lights({ size = 12, bright }) {
  return (
    <span className="lights" aria-hidden="true">
      {['#e5484d', '#b77400', '#18a36b'].map((color, i) => (
        <span key={color} style={{ width: size, height: size, background: color, opacity: bright === undefined || bright === i ? 1 : 0.35 }} />
      ))}
    </span>
  );
}

export const Brand = ({ bright }) => <><Lights bright={bright} /><span className="brand-name">Lectern</span></>;
