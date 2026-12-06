import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@xyflow/react/dist/style.css';
import './index.css';
import { App } from './App';
import { I18nProvider } from './i18n';
import { SettingsProvider } from './settings';
import { ThemeProvider } from './theme';
import { ToastProvider } from './components/Toast';
import { TooltipProvider } from './components/ui/tooltip';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ThemeProvider>
      <I18nProvider>
        <SettingsProvider>
          <TooltipProvider delayDuration={250}>
            <ToastProvider>
              <App />
            </ToastProvider>
          </TooltipProvider>
        </SettingsProvider>
      </I18nProvider>
    </ThemeProvider>
  </StrictMode>,
);
