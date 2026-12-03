import { createApp, h, type App } from "vue";
import { ElConfigProvider } from "element-plus";
import { elementLocales } from "@toonflow/i18n/elementPlus";
import { locale } from "@toonflow/i18n/vue";
import type { UserSession } from "@toonflow/multi-tenant-user-web/types";
import { webBrand } from "@/lib/branding";
import http from "@/lib/http";
import { actualPlatform } from "@/lib/platform";
import { agentEnabled, currentUser, publicWeb, hostWeb, sharedAssetLibraryEnabled, workspaceSkillsEnabled } from "@/stores/multiTenant";

export async function initializeMultiTenant(): Promise<{ session: UserSession; app: App<Element> | undefined }> {
  const hostWindow = window as Window & { toonflowHostReady?: Promise<void> };
  await hostWindow.toonflowHostReady;
  const session = await http<UserSession>({ method: "GET", url: "/api/multiTenant/user/session", headers: { "Accept-Language": locale.value } });
  currentUser.value = session.user;
  publicWeb.value = session.publicWeb;
  hostWeb.value = session.host;
  agentEnabled.value = session.agentEnabled ?? (!session.enabled || session.user?.role === "admin");
  workspaceSkillsEnabled.value = session.workspaceSkillsEnabled ?? false;
  sharedAssetLibraryEnabled.value = !session.enabled || session.sharedAssetLibraryEnabled === true;
  let app: App<Element> | undefined;

  const adminPath = /^#\/multiTenant(?:\/|$)/.test(window.location.hash);
  const openNamedAdmin = adminPath && session.namedPlatformAdminLogin === true;
  if (session.publicWeb && !session.user && !openNamedAdmin) {
    const { default: userWeb } = await import("@toonflow/multi-tenant-user-web");
    app = createApp({ render: () => h(ElConfigProvider, { locale: elementLocales[locale.value] }, () => h(userWeb, {
      request: http, brand: webBrand, registrationEnabled: session.registrationEnabled, onAuthenticated: () => window.location.reload(),
    })) });
  } else if (openNamedAdmin || !session.publicWeb && (session.enabled || adminPath)) {
    const [{ createAdminRouter }, { RouterView }] = await Promise.all([
      import("@/pages/multiTenant/router"), import("vue-router"),
    ]);
    const router = createAdminRouter(openNamedAdmin);
    app = createApp({ render: () => h(ElConfigProvider, { locale: elementLocales[locale.value] }, () => h(RouterView)) });
    app.use(router);
    await router.isReady();
    if (actualPlatform.isLocalDesktop) {
      const { registerDesktopProtocol } = await import("@/lib/desktopProtocol");
      app.onUnmount(registerDesktopProtocol());
    }
  }
  return { session, app };
}
