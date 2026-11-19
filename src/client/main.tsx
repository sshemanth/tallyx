import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';

import { App } from './App.js';
import { LandingPage, type LaunchAppOptions } from './LandingPage.js';
import { PolicyPage, policySlugFromPath } from './PolicyPage.js';
import { VerifyEmailPage } from './VerifyEmailPage.js';
import { type ModuleId, loadEnabledModules, saveEnabledModules } from './modules.js';
import './styles.css';

type Route = 'landing' | 'app' | 'policy' | 'verify';

function readRouteFromLocation(): Route {
  if (typeof window === 'undefined') return 'landing';
  if (window.location.pathname.startsWith('/app')) return 'app';
  if (window.location.pathname.startsWith('/verify-email')) return 'verify';
  if (policySlugFromPath(window.location.pathname)) return 'policy';
  return 'landing';
}

function RootRouter(): JSX.Element {
  const [route, setRoute] = useState<Route>(() => readRouteFromLocation());
  const [launchOpts, setLaunchOpts] = useState<LaunchAppOptions>({});
  const [enabledModules, setEnabledModules] = useState<ModuleId[]>(() => loadEnabledModules());

  useEffect(() => {
    const onPopState = () => {
      setRoute(readRouteFromLocation());
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  function updateModules(next: ModuleId[]): void {
    setEnabledModules(saveEnabledModules(next));
  }

  function launchApp(opts?: LaunchAppOptions): void {
    setLaunchOpts(opts ?? {});
    if (!window.location.pathname.startsWith('/app')) {
      window.history.pushState({}, '', '/app');
    }
    setRoute('app');
    window.scrollTo({ top: 0 });
  }

  function backToSite(): void {
    setLaunchOpts({});
    if (window.location.pathname !== '/') {
      window.history.pushState({}, '', '/');
    }
    setRoute('landing');
    window.scrollTo({ top: 0 });
  }

  if (route === 'app') {
    return (
      <App
        initialOpenAuth={Boolean(launchOpts.authTab)}
        {...(launchOpts.authTab ? { initialAuthTab: launchOpts.authTab } : {})}
        {...(launchOpts.openBilling ? { initialOpenBilling: launchOpts.openBilling } : {})}
        enabledModules={enabledModules}
        onUpdateModules={updateModules}
        onBackToSite={backToSite}
      />
    );
  }

  if (route === 'verify') {
    return <VerifyEmailPage onHome={backToSite} />;
  }

  const policySlug = policySlugFromPath(window.location.pathname);
  if (route === 'policy' && policySlug) {
    return <PolicyPage slug={policySlug} onHome={backToSite} />;
  }

  return (
    <LandingPage
      enabledModules={enabledModules}
      onChangeModules={updateModules}
      onLaunchApp={launchApp}
    />
  );
}

const container = document.getElementById('root');
if (!container) throw new Error('#root not found');

createRoot(container).render(
  <StrictMode>
    <RootRouter />
  </StrictMode>,
);
