import React from 'react';

export type IconName =
  'menu'|'panel'|'plus'|'search'|'folder'|'folder-plus'|'lightbulb'|'chevron-down'|'chevron-right'|'chevron-left'|
  'arrow-up'|'arrow-left'|'bolt'|'refresh'|'settings'|'tools'|'chart'|'brain'|'plug'|
  'sparkles'|'star'|'chat'|'shield'|'close'|'more'|'copy'|'check'|'alert'|'sidebar'|
  'file'|'book'|'sun'|'moon';

type Props={name:IconName;size?:number;className?:string};
const shapes:Record<IconName,React.ReactNode>={
  menu:<><path d="M4 7h16M4 12h16M4 17h16"/></>,
  panel:<><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/></>,
  sidebar:<><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16M5 12h2"/></>,
  plus:<path d="M12 5v14M5 12h14"/>,
  search:<><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/></>,
  folder:<path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v10H3z"/>,
  'folder-plus':<><path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M12 11v6M9 14h6"/></>,
  lightbulb:<><path d="M9 18h6M10 22h4M12 2a7 7 0 0 0-4 12.7c.6.5 1 1.2 1 2v.3h6v-.3c0-.8.4-1.5 1-2A7 7 0 0 0 12 2z"/></>,
  'chevron-down':<path d="m6 9 6 6 6-6"/>,
  'chevron-right':<path d="m9 6 6 6-6 6"/>,
  'chevron-left':<path d="m15 18-6-6 6-6"/>,
  'arrow-up':<path d="M12 19V5m-7 7 7-7 7 7"/>,
  'arrow-left':<path d="M19 12H5m7 7-7-7 7-7"/>,
  bolt:<path d="M13 2 4 14h7l-1 8 9-12h-7l1-8z"/>,
  refresh:<><path d="M20 7v5h-5"/><path d="M4 17v-5h5"/><path d="M5.2 9a7.5 7.5 0 0 1 13.7-2L20 12M4 12l1.1 5a7.5 7.5 0 0 0 13.7-2"/></>,
  settings:<><circle cx="12" cy="12" r="3"/><path d="M4.4 9a8 8 0 0 0 0 6l-1.6 1.6 2.6 2.6L7 17.6a8 8 0 0 0 2 1l.5 2.3h5l.5-2.3a8 8 0 0 0 2-1l1.6 1.6 2.6-2.6-1.6-1.6a8 8 0 0 0 0-6l1.6-1.6-2.6-2.6L17 6.4a8 8 0 0 0-2-1L14.5 3h-5L9 5.4a8 8 0 0 0-2 1L5.4 4.8 2.8 7.4z"/></>,
  tools:<><path d="M14.5 6.5a5 5 0 0 0-6.2 6.2L3 18l3 3 5.3-5.3a5 5 0 0 0 6.2-6.2l-3.3 3.3-3-3z"/></>,
  chart:<><path d="M4 19V5M4 19h16M8 15v-4M13 15V7M18 15V9"/></>,
  brain:<><path d="M10 5a4 4 0 0 0-7 3 4 4 0 0 0 0 8 4 4 0 0 0 7 3V5zm4 0a4 4 0 0 1 7 3 4 4 0 0 1 0 8 4 4 0 0 1-7 3V5zm-4 4v5m4-5v5"/></>,
  plug:<><path d="M8 3v6M16 3v6M6 9h12v3a6 6 0 0 1-12 0V9zM12 18v3"/></>,
  sparkles:<><path d="m12 2 2.4 7.6L22 12l-7.6 2.4L12 22l-2.4-7.6L2 12l7.6-2.4z"/></>,
  star:<path d="m12 2 3.1 6.3 7 .9-5.1 5 .9 7-5.9-3.1-5.9 3.1.9-7-5.1-5 7-.9z"/>,
  chat:<path d="M5 4h14a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H9l-5 3V6a2 2 0 0 1 1-2z"/>,
  shield:<><path d="M12 2 4 5v6c0 5 3.3 8.2 8 11 4.7-2.8 8-6 8-11V5z"/><path d="m9 12 2 2 4-4"/></>,
  close:<path d="M5 5 19 19M19 5 5 19"/>,
  more:<><circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/></>,
  copy:<><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3"/></>,
  check:<path d="m5 12 5 5L20 7"/>,
  alert:<><path d="M12 3 2 20h20L12 3zM12 9v5M12 17h.01"/></>,
  file:<><path d="M6 3h9l4 4v14H6zM15 3v5h4M9 12h7M9 16h7"/></>,
  book:<><path d="M12 6c-3-2-7-2-10-1v14c3-1 7-1 10 1 3-2 7-2 10-1V5c-3-1-7-1-10 1zm0 0v14"/></>,
  sun:<><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></>,
  moon:<path d="M20 15.5A8 8 0 0 1 8.5 4 8 8 0 1 0 20 15.5z"/>
};
export function Icon({name,size=18,className}:Props){
  return <svg className={className} aria-hidden="true" focusable="false" viewBox="0 0 24 24"
    width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.7"
    strokeLinecap="round" strokeLinejoin="round">{shapes[name]}</svg>;
}
