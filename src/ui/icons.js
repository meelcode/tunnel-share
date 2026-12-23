const svg = (paths) => `<svg class="icon" viewBox="0 0 16 16" aria-hidden="true">${paths}</svg>`

export const ICONS = {
  arrow: svg('<path d="M8 2.5v10.5M3.5 8.5 8 13l4.5-4.5"/>'),
  lock: svg('<rect x="3" y="7" width="10" height="7" rx="1.5"/><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2"/>'),
  copy: svg('<rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 5.5v-2a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2"/>'),
  check: svg('<path d="M3 8.5 6.5 12 13 4.5"/>'),
  clock: svg('<circle cx="8" cy="8" r="5.5"/><path d="M8 5.2V8l2 1.3"/>'),
  file: svg('<path d="M4 1.5h5l3.5 3.5v9.5H4z"/><path d="M9 1.5V5h3.5"/>'),
  close: svg('<path d="M4 4l8 8M12 4l-8 8"/>'),
  cancel: svg('<path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/>'),
  plus: svg('<path d="M8 3.5v9M3.5 8h9"/>'),
  more: svg('<path d="M3.5 8h.01M8 8h.01M12.5 8h.01"/>'),
  folder: svg('<path d="M1.8 12.8v-9.300h4.200l1.500 1.900h6.700v7.400z"/>'),
  link: svg('<path d="M6.800 9.200a2.600 2.600 0 0 0 3.700 0l2.300-2.300a2.600 2.600 0 0 0-3.700-3.700l-.8.8"/><path d="M9.200 6.800a2.600 2.600 0 0 0-3.700 0L3.200 9.100a2.600 2.600 0 0 0 3.700 3.700l.8-.8"/>'),
  stop: svg('<rect x="4" y="4" width="8" height="8" rx="1.5"/>'),
}
