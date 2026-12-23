import { MAC_DRIVER_APP } from "../../../shared/computer-setup.ts";
import type { Messages } from "../en/index.ts";

export const computer: Messages["computer"] = {
  title: "Számítógép irányítása",
  intro:
    "Kísérleti funkció — még alakul, és lehetnek hibái. Az ágensek látják az ezen a gépen megnyitott alkalmazásokat, és a háttérben kattintanak és gépelnek bennük. Minden beszélgetésben alkalmazásonként egyszer kérnek engedélyt. A sandboxban vagy szobában dolgozó ágensek nem kapják meg.",
  unsupported: "Ehhez a rendszerhez nincs cua-driver, ezért az ágensek nem irányíthatják ezt a gépet.",
  setUp: (megabytes) => `Beállítás (${megabytes} MB letöltése)`,
  tryAgain: "Újra",
  about: "A nyílt forráskódú cua-drivert tölti le. Használati adatot nem küld, és magától nem frissül.",
  settingUp: "A számítógép irányításának beállítása",
  downloading: (done, total) => `Letöltés: ${done} / ${total} MB`,
  cancel: "Mégse",
  grantsTitle: "Engedélyek a macOS-ben",
  grants: { accessibility: "Kisegítő lehetőségek", screenRecording: "Képernyőfelvétel" },
  grantsNewMac: {
    accessibility: "Rendszer- és appbiztonsági funkciók felülbírálása",
    screenRecording: "Képernyő- és rendszerhangfelvétel",
  },
  grantsFor: { accessibility: "kattintáshoz és gépeléshez", screenRecording: "hogy lássa az ablakokat" },
  given: "Megvan",
  missing: "Hiányzik",
  openSystemSettings: "Megnyitás a Rendszerbeállításokban",
  openSystemSettingsFor: (grant) => `${grant} megnyitása a Rendszerbeállításokban`,
  addByHand: `A macOS magától nem kérdez rá, ezért a ${MAC_DRIVER_APP} alkalmazást neked kell hozzáadnod mindkét lenti listához.`,
  copyPath: "Útvonal másolása",
  showDriver: "Megmutatás a Finderben",
  pickDriverHint: `A macOS fájlválasztójában nyomd meg a ⌘⇧G billentyűkombinációt és illeszd be az útvonalat, vagy húzd be a ${MAC_DRIVER_APP} alkalmazást a Finderből.`,
  grantSteps: {
    accessibility: [
      `Nyisd meg fent, kattints a + gombra (ha menü nyílik, válaszd az „App kiválasztása…” pontot), és válaszd ki a ${MAC_DRIVER_APP} alkalmazást.`,
      "Válaszd az „Appok kiválasztása” gombot, ha a macOS-ben egyesével szeretnéd korlátozni („Előbb rákérdezés” vagy „Mindig”), vagy a „Rendszerbiztonsági funkciók felülbírálása” gombot (a megerősítéseken végigmenve a „Rendszer- és appbiztonsági funkciók felülbírálásának engedélyezése” gombig), hogy bármelyik, a Miradorban engedélyezett appot irányíthassa.",
    ],
    screenRecording: [
      "Nyisd meg fent, és a felső lista („Képernyő- és rendszerhangfelvétel”) alatti + gombra kattints — ne az alatta lévő „Csak rendszerhang felvétele” listáéra.",
      `Válaszd ki a ${MAC_DRIVER_APP} alkalmazást, és ellenőrizd, hogy be van-e kapcsolva.`,
    ],
  },
  firstLookPrompt: `Amikor egy ágens először néz meg egy ablakot, a macOS egyszer rákérdez, hogy a ${MAC_DRIVER_APP} megkerülheti-e a privátablak-választót a képernyő eléréséhez — kattints az „Engedélyezés” gombra.`,
  turnOnDriver: `Nyisd meg a listát a fenti gombbal, és kapcsold be a ${MAC_DRIVER_APP} alkalmazást. Ha nincs a listában, add hozzá a + gombbal.`,
  movesOn: "Amint mindkét engedély megvan, ez az oldal magától továbblép.",
  allow: "Az ágensek irányíthatják ezt a gépet",
  states: { ready: "Kész", checking: "Ellenőrzés…", off: "Kikapcsolva", problem: "Nem működik" },
  caution:
    "Az engedélykérés a tévedésektől véd, nem biztonsági határ: amíg ez be van állítva, a sandbox nélkül futó ágens a shellből a Mirador kérdése nélkül is elérheti.",
  remove: "Eltávolítás",
  confirmRemove: "Eltávolítod?",
  confirmRemoveHint: "Az eltávolításhoz kattints még egyszer",
  removeHint: "Törli a letöltött programot.",
  removeHintMac: "Törli a letöltött programot. A macOS-ben adott engedélyt a Rendszerbeállításokban vonhatod vissza.",
  card: {
    control: (app) => `${app} irányítása`,
    controlHint: "Az ágens látja az alkalmazás ablakait, és a háttérben kattint és gépel bennük. Közben te más alkalmazásban dolgozhatsz.",
    reach: {
      terminal: "Ez egy terminál, így az ágens bármilyen parancsot futtathat benne.",
      browser: "Ez egy böngésző, így az ágens azokat az oldalakat is használhatja, ahol be vagy jelentkezve.",
    },
    foreground: (app) => `${app} előtérbe hozása`,
    foregroundHint: "Ez a háttérben nem megy. Az ágens a te egeredet és billentyűzetedet használja, és az alkalmazás előre kerül.",
    options: {
      conversation: "Engedélyezés ebben a beszélgetésben",
      turn: "Engedélyezés a kör végéig",
      once: "Engedélyezés csak most",
      deny: "Elutasítás",
    },
  },
  yolo: "Gép-YOLO",
};
