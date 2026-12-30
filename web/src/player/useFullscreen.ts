// The player on the whole screen. The page itself goes full screen, not the player's element: menus, dialogs, tooltips
// and toasts are portals beside it and would stay behind. What gives way to the picture is the stylesheet's
// (fullbar.css). Esc is the browser's: it leaves full screen before any key reaches the page.
import { useCallback, useEffect, useState } from 'react';
import { toastError } from '../lib/toast.ts';

export function useFullscreen(): { on: boolean; can: boolean; toggle: () => void } {
  const [on, setOn] = useState(() => !!document.fullscreenElement);
  useEffect(() => {
    const f = () => setOn(!!document.fullscreenElement);
    document.addEventListener('fullscreenchange', f);
    return () => {
      document.removeEventListener('fullscreenchange', f);
      // leaving the player leaves full screen too: the library has no button for it
      if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    };
  }, []);
  const toggle = useCallback(() => {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    else void document.documentElement.requestFullscreen().catch(toastError);
  }, []);
  return { on, can: document.fullscreenEnabled, toggle };
}
