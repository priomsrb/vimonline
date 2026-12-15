// index.html's entry: the about page or the editor, as index.html's inline script chose (start-page.ts).
// Each loads only its own code and CSS.
import { EDITOR_STATE, markEditorOpened } from './about/start-page';

if (document.documentElement.dataset.page === 'about') {
  void import('./about/about');
} else {
  markEditorOpened();
  // The about page's text, in the HTML for search engines and link previews (vite.config.ts): not the editor's.
  document.getElementById('about')?.remove();
  // Started from the about page at / (its own history entry): Back to the about page's entry may stay in this
  // document (it does after a reload), so only popstate says so. Load the page again; index.html picks the
  // about page for that entry.
  if (history.state?.vimonline === EDITOR_STATE.vimonline) {
    addEventListener('popstate', () => { if (history.state?.vimonline !== EDITOR_STATE.vimonline) location.reload(); });
  }
  void import('./main');
}
