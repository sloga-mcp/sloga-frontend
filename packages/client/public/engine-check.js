/*
 * Tells the user to update when the engine drawing this page is too old for
 * the app's styles.
 *
 * All of the app's CSS sits in cascade layers (`@layer`), which arrived in
 * Chrome 99, Safari 15.4 and Firefox 97. An older engine drops every rule, so
 * the app shows as bare text and default buttons. On Android the engine is a
 * separate app (Android System WebView) that some phones stop updating.
 *
 * This file must run on those engines, so it is separate from the bundle and
 * has rules of its own:
 *  - ES5 syntax only (engineCheck.test.ts parses it as ES5);
 *  - loaded by a plain <script src>, never inline: the phone shells' content
 *    security policy refuses inline scripts;
 *  - styles set directly on each element, never through the app's CSS;
 *  - its own short translations, because the app's catalogs need the bundle.
 */
(function () {
  "use strict";

  var NEEDED_CHROMIUM = 99;
  var DISMISS_KEY = "sloga-engine-check-dismissed";
  var WEBVIEW_URL =
    "https://play.google.com/store/apps/details?id=com.google.android.webview";
  var CHROME_URL =
    "https://play.google.com/store/apps/details?id=com.android.chrome";

  var TEXT = {
    en: {
      appTitle: "Android System WebView needs an update",
      appBody:
        "It is the part of your phone that draws this app. Yours is too old, so Sloga will look broken.",
      version: "Your version: %1. Needed: %2 or newer.",
      steps: "Update both of these, then close Sloga and open it again.",
      stuck:
        "No update offered? Install any waiting Android system updates, restart the phone and check again. You can also use Sloga in an up-to-date browser, such as Firefox, at app.sloga.gg.",
      webTitle: "This browser is too old for Sloga",
      webBody:
        "Sloga will look broken in it. Update the browser, or the system it came with, then open Sloga again.",
      proceed: "Continue anyway"
    },
    pt: {
      appTitle: "O Android System WebView precisa ser atualizado",
      appBody:
        "Ele é a parte do celular que desenha este aplicativo. O seu é antigo demais, então o Sloga vai aparecer quebrado.",
      version: "Sua versão: %1. Necessária: %2 ou mais nova.",
      steps: "Atualize os dois abaixo, depois feche o Sloga e abra de novo.",
      stuck:
        "Não apareceu atualização? Instale as atualizações pendentes do Android, reinicie o celular e verifique de novo. Você também pode usar o Sloga em um navegador atualizado, como o Firefox, em app.sloga.gg.",
      webTitle: "Este navegador é antigo demais para o Sloga",
      webBody:
        "O Sloga vai aparecer quebrado nele. Atualize o navegador, ou o sistema que veio com ele, e abra o Sloga de novo.",
      proceed: "Continuar assim mesmo"
    },
    es: {
      appTitle: "Hay que actualizar Android System WebView",
      appBody:
        "Es la parte del teléfono que dibuja esta aplicación. La tuya es demasiado antigua, así que Sloga se verá mal.",
      version: "Tu versión: %1. Necesaria: %2 o posterior.",
      steps: "Actualiza las dos, luego cierra Sloga y ábrelo de nuevo.",
      stuck:
        "¿No aparece ninguna actualización? Instala las actualizaciones pendientes de Android, reinicia el teléfono y vuelve a mirar. También puedes usar Sloga en un navegador actualizado, como Firefox, en app.sloga.gg.",
      webTitle: "Este navegador es demasiado antiguo para Sloga",
      webBody:
        "Sloga se verá mal en él. Actualiza el navegador, o el sistema con el que vino, y abre Sloga de nuevo.",
      proceed: "Continuar de todos modos"
    },
    fr: {
      appTitle: "Android System WebView doit être mis à jour",
      appBody:
        "C'est la partie du téléphone qui affiche cette application. La vôtre est trop ancienne, Sloga s'affichera mal.",
      version: "Votre version : %1. Requise : %2 ou plus récente.",
      steps: "Mettez à jour les deux, puis fermez Sloga et rouvrez-le.",
      stuck:
        "Aucune mise à jour proposée ? Installez les mises à jour Android en attente, redémarrez le téléphone et vérifiez à nouveau. Vous pouvez aussi utiliser Sloga dans un navigateur à jour, comme Firefox, sur app.sloga.gg.",
      webTitle: "Ce navigateur est trop ancien pour Sloga",
      webBody:
        "Sloga s'y affichera mal. Mettez à jour le navigateur, ou le système avec lequel il est fourni, puis rouvrez Sloga.",
      proceed: "Continuer quand même"
    },
    de: {
      appTitle: "Android System WebView muss aktualisiert werden",
      appBody:
        "Das ist der Teil des Handys, der diese App anzeigt. Deine Version ist zu alt, deshalb wird Sloga falsch dargestellt.",
      version: "Deine Version: %1. Benötigt: %2 oder neuer.",
      steps: "Aktualisiere beide, schließe Sloga dann und öffne es neu.",
      stuck:
        "Kein Update verfügbar? Installiere ausstehende Android-Updates, starte das Handy neu und sieh noch einmal nach. Du kannst Sloga auch in einem aktuellen Browser wie Firefox unter app.sloga.gg nutzen.",
      webTitle: "Dieser Browser ist zu alt für Sloga",
      webBody:
        "Sloga wird darin falsch dargestellt. Aktualisiere den Browser oder das System, zu dem er gehört, und öffne Sloga dann neu.",
      proceed: "Trotzdem fortfahren"
    }
  };

  /** Whether the engine applies rules inside a cascade layer */
  function layersWork() {
    if (window.CSSLayerBlockRule) return true;

    // The interface is missing. Ask the engine itself before telling anyone
    // to update.
    var style = document.createElement("style");
    var probe = document.createElement("div");
    style.textContent =
      "@layer sloga-check{.sloga-check{position:fixed;top:-99px;width:7px;height:1px}}";
    probe.className = "sloga-check";
    document.head.appendChild(style);
    document.body.appendChild(probe);
    var works = window.getComputedStyle(probe).width === "7px";
    document.body.removeChild(probe);
    document.head.removeChild(style);
    return works;
  }

  function dismissed() {
    try {
      return window.sessionStorage.getItem(DISMISS_KEY) === "1";
    } catch (e) {
      return false;
    }
  }

  function add(parent, tag, css, text) {
    var el = document.createElement(tag);
    el.style.cssText = css;
    if (text) el.textContent = text;
    parent.appendChild(el);
    return el;
  }

  function show() {
    var agent = navigator.userAgent;
    var language = String(navigator.language || "en")
      .slice(0, 2)
      .toLowerCase();
    var text = TEXT.hasOwnProperty(language) ? TEXT[language] : TEXT.en;
    // "wv" is how Android marks a page drawn inside an app
    var inApp = /Android/.test(agent) && /; wv\)/.test(agent);
    var version = /Chrome\/(\d+)/.exec(agent);

    var screen = add(
      document.body,
      "div",
      "position:fixed;top:0;right:0;bottom:0;left:0;z-index:2147483647;overflow:auto;box-sizing:border-box;padding:48px 24px;background:#101823;color:#f2f5f8;font:16px/1.5 sans-serif;text-align:center"
    );
    screen.id = "engine-check";
    screen.setAttribute("role", "alertdialog");
    screen.setAttribute("aria-labelledby", "engine-check-title");

    var box = add(screen, "div", "max-width:420px;margin:0 auto");
    add(
      box,
      "h1",
      "margin:0 0 16px;font-size:22px;line-height:1.3;font-weight:bold",
      inApp ? text.appTitle : text.webTitle
    ).id = "engine-check-title";
    add(box, "p", "margin:0 0 16px", inApp ? text.appBody : text.webBody);

    if (inApp) {
      if (version) {
        add(
          box,
          "p",
          "margin:0 0 16px;color:#b6c2cf",
          text.version
            .replace("%1", version[1])
            .replace("%2", String(NEEDED_CHROMIUM))
        );
      }
      add(box, "p", "margin:0 0 16px", text.steps);

      // Both: up to Android 9 the installed Chrome draws apps, from
      // Android 10 it is Android System WebView
      var links = [
        ["Android System WebView", WEBVIEW_URL],
        ["Google Chrome", CHROME_URL]
      ];
      for (var i = 0; i < links.length; i++) {
        var link = add(
          box,
          "a",
          "display:block;margin:0 0 12px;padding:14px;border-radius:24px;background:#3ba55d;color:#fff;font-weight:bold;text-decoration:none",
          links[i][0]
        );
        link.href = links[i][1];
        link.target = "_blank";
        link.rel = "noopener noreferrer";
      }
      add(
        box,
        "p",
        "margin:20px 0 0;font-size:14px;color:#b6c2cf",
        text.stuck
      );
    }

    var proceed = add(
      box,
      "button",
      "margin:20px 0 0;padding:12px;border:0;background:none;color:#b6c2cf;font:inherit;text-decoration:underline",
      text.proceed
    );
    proceed.type = "button";
    proceed.onclick = function () {
      try {
        window.sessionStorage.setItem(DISMISS_KEY, "1");
      } catch (e) {
        // Storage refused: the notice comes back on the next load
      }
      document.body.removeChild(screen);
    };
  }

  // Never let this check stop the app from starting
  try {
    if (!layersWork() && !dismissed()) show();
  } catch (e) {
    if (window.console) console.warn("engine check failed", e);
  }
})();
