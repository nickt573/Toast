// Stroke icons for the phone tab bar.
const PATHS = {
  home: <><path d="M7 20v-8.4A3.8 3.8 0 0 1 4.8 8 4 4 0 0 1 8.8 4h6.4a4 4 0 0 1 4 4 3.8 3.8 0 0 1-2.2 3.6V20z" /><circle cx="10" cy="13.5" r="1" fill="currentColor" stroke="none" /><circle cx="14" cy="13.5" r="1" fill="currentColor" stroke="none" /></>,
  plans: <><rect x="5" y="4" width="14" height="16" rx="2" /><path d="M9 9h6M9 13h6M9 17h3" /></>,
  decks: <><rect x="7" y="7" width="12" height="13" rx="2" /><path d="M5 16V6a2 2 0 0 1 2-2h8" /></>,
  notebooks: <><path d="M6 4h11a1 1 0 0 1 1 1v15H7a1 1 0 0 1-1-1z" /><path d="M6 17a1 1 0 0 1 1-1h11" /><path d="M10 8h5" /></>,
  stats: <><path d="M5 20h14" /><path d="M7 20v-6M12 20V6M17 20v-9" /></>,
  togo: <><path d="M6 9h12l-1 11H7z" /><path d="M9 9V7a3 3 0 0 1 6 0v2" /></>,
};

export default function TabIcon({ name }) {
  return (
    <svg className="m-tab-ico" viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor"
      strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {PATHS[name]}
    </svg>
  );
}
