const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

// Konfiguration
const CONFIG = {
  sessionFile: 'apple-session.json',
  downloadDir: 'downloads',
  slowMo: 50,
  timeout: 30000
};

// Utility Funktionen
function sanitizeFilename(filename) {
  return filename
    .replace(/[/\\?%*:|"<>]/g, '-')
    .replace(/\s+/g, '_')
    .replace(/€/g, 'EUR')
    .substring(0, 150);
}

// Hinweis: \w matcht in JS keine Umlaute, deshalb [^\s]+ für den Monat
// (sonst scheitert "März" und das Datum bleibt "unknown").
const DATE_REGEX = /(\d{1,2}\.\s+[^\s]+\s+\d{4})/;

function parseGermanDate(dateStr) {
  const months = {
    'Jan.': '01', 'Feb.': '02', 'März': '03', 'Apr.': '04',
    'Mai': '05', 'Juni': '06', 'Juli': '07', 'Aug.': '08',
    'Sept.': '09', 'Okt.': '10', 'Nov.': '11', 'Dez.': '12'
  };
  
  const parts = dateStr.split(' ');
  if (parts.length >= 3) {
    const day = parts[0].replace('.', '').padStart(2, '0');
    const month = months[parts[1]] || '00';
    const year = parts[2];
    return `${year}-${month}-${day}`;
  }
  return dateStr.replace(/[.\s]/g, '-');
}

// Liefert ISO-Datum aus einem Button-Text, oder null wenn nicht erkennbar.
function extractDate(text) {
  const match = text.match(DATE_REGEX);
  return match ? parseGermanDate(match[1]) : null;
}

// Apple blendet einen Hinweisdialog zur Familienfreigabe ein, der saemtliche
// Klicks auf der Seite abfaengt. Rein informativ (keine Checkbox, keine AGB),
// wird mit "Weiter" geschlossen.
async function dismissInfoDialog(page) {
  try {
    const button = page.locator('div[role="dialog"] button[data-auto-test-id="RAP2.Global.Button.Continue"]');
    if (await button.count() > 0 && await button.first().isVisible()) {
      await button.first().click();
      await page.waitForTimeout(800);
      console.log('   ℹ️  Hinweisdialog geschlossen');
      return true;
    }
  } catch (e) {
    // Dialog ist waehrend der Pruefung verschwunden - nicht weiter schlimm
  }
  return false;
}

// Der gerade aufgeklappte .purchase-Container.
// WICHTIG: Apple laesst die Detail-DOMs nach dem Zuklappen stehen. Ein globales
// page.locator(...) zaehlt deshalb auch Reste vorheriger Eintraege - jede
// Pruefung muss auf diesen Container eingegrenzt werden.
async function findActivePurchase(page) {
  for (const purchase of await page.locator('.purchase').all()) {
    const button = purchase.locator('button[data-auto-test-id="RAP2.PurchaseList.PurchaseHeader.Button.ToggleDisclosure"]').first();
    if (await button.getAttribute('aria-expanded') === 'true') {
      return purchase;
    }
  }
  return null;
}

// Laedt per Scrollen die naechsten Eintraege nach und liefert die neue Anzahl.
// Apple braucht dafuer unterschiedlich lange; nach einer festen Sekunde wurde
// die Liste oft faelschlich fuer zu Ende gehalten. Deshalb bis zu 10 s warten
// und dabei erneut scrollen, falls das erste Scroll-Ereignis verpufft ist.
// Gleiche Anzahl wie vorher = die Liste ist wirklich zu Ende.
async function scrollForMore(page, previousCount) {
  const selector = 'button[data-auto-test-id="RAP2.PurchaseList.PurchaseHeader.Button.ToggleDisclosure"]';
  for (let attempt = 0; attempt < 20; attempt++) {
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await page.waitForTimeout(500);
    const count = await page.locator(selector).count();
    if (count > previousCount) {
      return count;
    }
  }
  return previousCount;
}

async function main(targetYear, since, skipExisting) {
  console.log('🍎 Apple Invoice Downloader v2\n');
  console.log('═══════════════════════════════════════\n');
  if (targetYear) {
    console.log(`🎯 Ziel-Jahr: ${targetYear}\n`);
  }
  if (since) {
    console.log(`🎯 Belege ab: ${since}\n`);
  }
  if (skipExisting) {
    console.log('↷ Bereits vorhandene Belege werden übersprungen\n');
  }
  
  const browser = await chromium.launch({ 
    headless: false,
    slowMo: CONFIG.slowMo
  });
  
  const hasSession = fs.existsSync(CONFIG.sessionFile);
  const context = hasSession 
    ? await browser.newContext({ 
        storageState: CONFIG.sessionFile,
        viewport: { width: 1280, height: 1024 }
      })
    : await browser.newContext({
        viewport: { width: 1280, height: 1024 }
      });
  
  const page = await context.newPage();
  page.setDefaultTimeout(CONFIG.timeout);

  // Apple liefert Belege ueber /api/order/<nr>/invoice.html aus. Antwortet die
  // API mit einem Fehler, gibt es keinen Beleg - ohne dass die Seite das zeigt.
  let invoiceApiFailed = false;
  page.on('response', (response) => {
    if (/\/api\/order\/[^/]+\/invoice\.html/.test(response.url()) && response.status() >= 400) {
      invoiceApiFailed = true;
      console.log(`   ⚠️  Apple-API: HTTP ${response.status()} für den Beleg`);
    }
  });

  try {
    // Zu Apple navigieren
    console.log('🌐 Navigiere zu reportaproblem.apple.com...');
    await page.goto('https://reportaproblem.apple.com/', {
      waitUntil: 'networkidle'
    });
    
    // Warten auf Kaufhistorie
    console.log('⏳ Warte auf Kaufhistorie (Login falls nötig)...');
    
    try {
      // 5 Minuten: Login inkl. 2FA dauert laenger als die frueheren 60 s.
      // Mit gueltiger Session kommt die Liste ohnehin sofort.
      await page.waitForSelector('button[data-auto-test-id="RAP2.PurchaseList.PurchaseHeader.Button.ToggleDisclosure"]', {
        timeout: 300000
      });

      // Immer speichern: War die vorhandene Session abgelaufen, wird sie so
      // nach dem Login durch die frische ersetzt (frueher blieb die alte liegen).
      await context.storageState({ path: CONFIG.sessionFile });
      console.log(hasSession ? '✅ Kaufhistorie geladen, Session aufgefrischt\n' : '✅ Session gespeichert!\n');
      
      // Hinweisdialog schliessen - er faengt sonst alle folgenden Klicks ab
      await dismissInfoDialog(page);

      // Auf "Alle" umschalten (falls Family Account vorhanden)
      console.log('🔄 Prüfe Account-Auswahl...');
      try {
        const familySelect = page.locator('select[data-auto-test-id="RAP2.FilterPurchases.Select.FamilyMember"]');
        const selectCount = await familySelect.count();

        if (selectCount > 0) {
          console.log('   Family Account gefunden - wechsle zu "Alle"');
          await familySelect.selectOption({ label: 'Alle' });
          await page.waitForTimeout(2000);
          await page.waitForSelector('button[data-auto-test-id="RAP2.PurchaseList.PurchaseHeader.Button.ToggleDisclosure"]');
          await dismissInfoDialog(page);
          console.log('✅ Auf "Alle" umgeschaltet\n');
        } else {
          console.log('✅ Einzelner Account (kein Family Sharing)\n');
        }
      } catch (e) {
        console.log('✅ Einzelner Account (kein Family Sharing)\n');
      }
      
    } catch (error) {
      console.log('\n❌ Fehler beim Laden der Kaufhistorie!');
      throw error;
    }
    
    // SCHRITT 1: Alle Bestellungen sammeln (mit Infinite Scroll)
    console.log('📋 Sammle alle Bestellungen...\n');

    // Scrollen bis die gewünschte Zeitspanne sicher komplett geladen ist.
    // - mit since: bis ein Eintrag ÄLTER als since auftaucht
    // - mit targetYear: bis Einträge aus dem Jahr davor sichtbar sind
    // - ohne beides: Verhalten wie zuvor (stoppt bei currentYear - 1)
    const stopYear = targetYear
      ? targetYear - 1
      : new Date().getFullYear() - 1;

    console.log(since
      ? `⏬ Scrolle bis Einträge vor ${since} sichtbar sind (um alles ab ${since} zu erfassen)...`
      : `⏬ Scrolle bis Einträge aus ${stopYear} sichtbar sind${targetYear ? ` (um alles aus ${targetYear} zu erfassen)` : ''}...`);
    let currentCount = 0;
    let scrollAttempts = 0;
    const maxScrollAttempts = 50;
    let reachedStop = false;

    while (scrollAttempts < maxScrollAttempts && !reachedStop) {
      // Aktuelle Anzahl zählen
      currentCount = await page.locator('button[data-auto-test-id="RAP2.PurchaseList.PurchaseHeader.Button.ToggleDisclosure"]').count();

      // Prüfe ob wir weit genug zurück sind
      const visibleTexts = await page.locator('button[data-auto-test-id="RAP2.PurchaseList.PurchaseHeader.Button.ToggleDisclosure"]').allTextContents();
      for (const text of visibleTexts) {
        if (since) {
          // Einträge ohne lesbares Datum beenden das Scrollen nicht
          const date = extractDate(text);
          if (date && date < since) {
            reachedStop = true;
            break;
          }
        } else if (text.includes(String(stopYear))) {
          reachedStop = true;
          break;
        }
      }

      if (reachedStop) {
        console.log(since
          ? `✅ Einträge vor ${since} gefunden (${currentCount} Käufe geladen)\n`
          : `✅ Einträge aus ${stopYear} gefunden (${currentCount} Käufe geladen)\n`);
        break;
      }

      // Ans Ende scrollen und auf neue Einträge warten
      const newCount = await scrollForMore(page, currentCount);

      // Wenn keine neuen Einträge, sind wir am Ende
      if (newCount === currentCount) {
        console.log(since
          ? `✅ Ende der Liste erreicht (${currentCount} Käufe, nichts vor ${since} gefunden)\n`
          : `✅ Ende der Liste erreicht (${currentCount} Käufe, kein ${stopYear} gefunden)\n`);
        break;
      }
      
      console.log(`   ${newCount} Käufe geladen...`);
      scrollAttempts++;
    }
    
    if (scrollAttempts >= maxScrollAttempts) {
      console.log(`⚠️  Max Scroll-Versuche erreicht (${currentCount} Käufe)\n`);
    }
    
    // Zurück nach oben scrollen
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForTimeout(500);
    
    const orders = [];
    let skippedCount = 0;

    // Alle Kopfzeilen in einem Rutsch lesen. Frueher wurde fuer jeden Eintrag
    // die komplette Liste neu geholt - bei 500 Kaeufen rund 20 Minuten.
    const headerTexts = await page.locator('button[data-auto-test-id="RAP2.PurchaseList.PurchaseHeader.Button.ToggleDisclosure"]').allTextContents();

    // Mit --skip-existing: Bestellnummern, die schon als PDF vorliegen
    const existingOrderIds = new Set();
    if (skipExisting) {
      const dir = path.join(process.cwd(), CONFIG.downloadDir);
      if (fs.existsSync(dir)) {
        for (const f of fs.readdirSync(dir)) {
          const m = f.match(/_([A-Z0-9]{10,})\.pdf$/);
          if (m && fs.statSync(path.join(dir, f)).size >= 5000) {
            existingOrderIds.add(m[1]);
          }
        }
      }
    }

    for (let i = 0; i < headerTexts.length; i++) {
      try {
        // nth() wird bei jeder Verwendung neu aufgeloest - wichtig, da React
        // beim Auf- und Zuklappen neu rendert
        const button = page.locator('button[data-auto-test-id="RAP2.PurchaseList.PurchaseHeader.Button.ToggleDisclosure"]').nth(i);
        const buttonText = headerTexts[i];

        const amountMatch = buttonText.match(/([\d,]+)\s*€/);
        const orderIdMatch = buttonText.match(/([A-Z0-9]{10,})/);

        if (orderIdMatch) {
          const orderId = orderIdMatch[1];
          const parsedDate = extractDate(buttonText);
          const date = parsedDate || 'unknown';
          const amount = amountMatch ? amountMatch[1].replace(',', '.') : 'unknown';

          // Datumsfilter. Einträge ohne lesbares Datum werden bewusst NICHT
          // verworfen - lieber ein Beleg zu viel als ein fehlender.
          if (!parsedDate) {
            console.log(`?  Datum nicht erkennbar - ${orderId} (wird trotzdem geladen)`);
          } else if (since && parsedDate < since) {
            console.log(`↷ ${date} - ${orderId} (übersprungen, vor ${since})`);
            continue;
          } else if (targetYear && !parsedDate.startsWith(String(targetYear))) {
            console.log(`↷ ${date} - ${orderId} (übersprungen, nicht ${targetYear})`);
            continue;
          }

          // Schon vorhandene Belege gar nicht erst aufklappen - das Aufklappen
          // ist der langsame Teil der Sammelphase.
          if (existingOrderIds.has(orderId)) {
            console.log(`↷ ${date} - ${orderId} (schon vorhanden)`);
            skippedCount++;
            continue;
          }

          // Prüfen ob dieser Button bereits expanded ist
          const ariaExpanded = await button.getAttribute('aria-expanded');
          
          // Falls expanded, erst schließen
          if (ariaExpanded === 'true') {
            await button.click();
            await page.waitForTimeout(300);
          }
          
          // Jetzt öffnen
          await button.click();
          await page.waitForTimeout(800); // Mehr Zeit zum Laden
          
          // Warte kurz damit die Details geladen sind
          await page.waitForTimeout(500);

          // Alles nur innerhalb des aufgeklappten Eintrags prüfen - global
          // wuerden Reste bereits zugeklappter Eintraege mitgezaehlt.
          const activePurchase = await findActivePurchase(page);

          if (!activePurchase) {
            console.log(`   ⚠️  Kein aufgeklappter Eintrag gefunden - ${orderId} übersprungen`);
            await page.waitForTimeout(300);
            continue;
          }

          // Warten bis die Details wirklich da sind. Ohne das koennte ein
          // langsam nachgeladener Beleg-Button als "kein Beleg" durchgehen -
          // ein fehlender Beleg faellt in der Buchhaltung nicht auf.
          const receiptSelector = 'button[data-auto-test-id="RAP2.PurchaseList.PurchaseDetails.Button.ViewReceipt"]';
          const noInvoiceSelector = 'div[data-auto-test-id="RAP2.PurchaseList.PurchaseDetails.Label.NoInvoice"]';
          let detailsReady = false;
          for (let wait = 0; wait < 12; wait++) {
            const receipts = await activePurchase.locator(receiptSelector).count();
            const labels = await activePurchase.locator(noInvoiceSelector).count();
            const text = await activePurchase.textContent();
            if (receipts > 0 || labels > 0 || /kostenlos/i.test(text)) {
              detailsReady = true;
              break;
            }
            await page.waitForTimeout(500);
          }

          // Entscheidend ist, ob es einen "Beleg anzeigen"-Button gibt.
          // Das NoInvoice-Label allein reicht nicht: Gratis-Kaeufe (0,00 €)
          // tragen es nicht, haben aber trotzdem keinen Beleg.
          const hasInvoice = await activePurchase.locator(receiptSelector).count() > 0;

          if (!detailsReady) {
            console.log(`   ⚠️  ${orderId}: Details luden nicht - bitte manuell prüfen`);
          }

          // Produktname direkt hier extrahieren
          let productName = 'unknown';
          if (hasInvoice) {
            try {
              // Die Produkte sind in .pli-list, nicht in .purchase-details!
              const titleDivs = await activePurchase.locator('.pli-title div[aria-label]').all();

              if (titleDivs.length > 0) {
                const names = [];
                for (let idx = 0; idx < Math.min(titleDivs.length, 2); idx++) {
                  const ariaLabel = await titleDivs[idx].getAttribute('aria-label');
                  if (ariaLabel && ariaLabel.trim()) {
                    names.push(ariaLabel.trim());
                  }
                }
                if (names.length > 0) {
                  productName = names.join('_')
                    .substring(0, 40)
                    .replace(/[^a-zA-Z0-9äöüÄÖÜß\s]/g, '')
                    .replace(/\s+/g, '_');
                }
              }
            } catch (e) {
              console.log(`   ⚠️  Produktname-Fehler: ${e.message}`);
            }
          }
          
          // Wieder zuklappen
          await button.click();
          await page.waitForTimeout(300);
          
          if (hasInvoice) {
            orders.push({ orderId, date, amount, productName });
            console.log(`✓ ${date} - ${amount}€ - ${productName} - ${orderId}`);
          } else {
            console.log(`⊘ ${date} - ${amount}€ - ${orderId} (kein Beleg)`);
          }
        }
      } catch (e) {
        console.log(`⚠️  Fehler bei Bestellung ${i + 1}: ${e.message}`);
      }
    }
    
    console.log(`\n📦 ${orders.length} Bestellungen mit Belegen gefunden${skippedCount ? ` (dazu ${skippedCount} schon vorhanden)` : ''}\n`);
    
    if (orders.length === 0) {
      console.log('⚠️  Keine Bestellungen zum Herunterladen gefunden!');
      await browser.close();
      return;
    }
    
    // Download-Ordner vorbereiten
    const downloadPath = path.join(process.cwd(), CONFIG.downloadDir);
    console.log(`📁 Download-Ordner: ${downloadPath}`);
    
    if (!fs.existsSync(downloadPath)) {
      fs.mkdirSync(downloadPath, { recursive: true });
      console.log('   ✓ Ordner erstellt');
    } else {
      console.log('   ✓ Ordner existiert');
    }
    console.log();
    
    // SCHRITT 2: Jede Bestellung einzeln laden
    console.log('═══════════════════════════════════════');
    console.log('📥 STARTE DOWNLOAD');
    console.log('═══════════════════════════════════════\n');
    
    let successCount = 0;
    let errorCount = 0;
    const failedOrders = [];
    
    for (let i = 0; i < orders.length; i++) {
      const order = orders[i];
      console.log(`\n[${i + 1}/${orders.length}] ${order.orderId}`);
      console.log('─'.repeat(40));

      try {
        // Zurück zur Hauptseite
        await page.goto('https://reportaproblem.apple.com/', {
          waitUntil: 'networkidle'
        });
        
        await dismissInfoDialog(page);

        // Auf "Alle" schalten (falls vorhanden)
        try {
          const familySelect = page.locator('select[data-auto-test-id="RAP2.FilterPurchases.Select.FamilyMember"]');
          if (await familySelect.count() > 0) {
            await familySelect.selectOption({ label: 'Alle' });
            await page.waitForTimeout(1500);
            await dismissInfoDialog(page);
          }
        } catch (e) {
          // Kein Family Account - einfach weitermachen
        }
        
        // Finde den Button für diese Bestellung
        console.log(`🔍 Suche ${order.orderId}...`);
        
        // Scrolle durch die Liste bis wir die Bestellung finden
        let targetButton = null;
        let scrollAttempts = 0;
        // Bis Anfang 2025 sind es ~18 Nachladeschritte (je ~30 Kaeufe)
        const maxScrollAttempts = 60;
        const match = page.locator('button[data-auto-test-id="RAP2.PurchaseList.PurchaseHeader.Button.ToggleDisclosure"]', { hasText: order.orderId });

        while (!targetButton && scrollAttempts < maxScrollAttempts) {
          // Ein einziger Aufruf statt jede Kopfzeile einzeln abzufragen
          if (await match.count() > 0) {
            targetButton = match.first();
            break;
          }

          // Sonst weiter scrollen
          const currentCount = await page.locator('button[data-auto-test-id="RAP2.PurchaseList.PurchaseHeader.Button.ToggleDisclosure"]').count();
          const newCount = await scrollForMore(page, currentCount);

          if (newCount === currentCount) {
            // Keine neuen Einträge mehr
            console.log(`   ⚠️  Ende der Liste erreicht, Bestellung nicht gefunden`);
            break;
          }
          
          scrollAttempts++;
        }
        
        if (!targetButton) {
          console.log('❌ Bestellung nicht gefunden in Liste');
          errorCount++;
          continue;
        }
        
        // Details öffnen
        console.log('📂 Öffne Details...');
        await targetButton.click();
        await page.waitForTimeout(800);
        
        // Produktname aus bereits gesammelten Daten verwenden
        const productName = order.productName || 'unknown';
        console.log(`📦 Produkt: ${productName}`);
        
        // Beleg-Button finden und klicken - nur im aufgeklappten Eintrag,
        // sonst erwischt man den Beleg eines anderen Kaufs
        console.log('📄 Öffne Beleg...');
        const activePurchase = await findActivePurchase(page);

        if (!activePurchase) {
          console.log('❌ Eintrag liess sich nicht aufklappen');
          errorCount++;
          failedOrders.push({ ...order, grund: 'Eintrag liess sich nicht aufklappen' });
          continue;
        }

        const invoiceButton = activePurchase.locator('button[data-auto-test-id="RAP2.PurchaseList.PurchaseDetails.Button.ViewReceipt"]').first();

        if (await invoiceButton.count() === 0) {
          console.log('❌ Beleg-Button nicht gefunden');
          errorCount++;
          failedOrders.push({ ...order, grund: 'Beleg-Button nicht gefunden' });
          continue;
        }

        invoiceApiFailed = false;
        await invoiceButton.click();

        // Warten bis die Rechnung geladen ist
        // (könnte Modal sein oder neue Seite)
        await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});

        // Apple laedt den Beleg per API in ein Overlay nach, das solange die
        // Klasse "loading" traegt. Verschwindet es wieder, hat die API den
        // Beleg nicht geliefert - dann darf kein leeres PDF entstehen.
        const overlayVisible = await page.locator('.receipt-overlay').count() > 0;
        if (overlayVisible) {
          const state = await page.waitForFunction(() => {
            const ov = document.querySelector('.receipt-overlay');
            if (!ov) return 'gone';
            return ov.classList.contains('loading') ? false : 'ready';
          }, { timeout: 45000 }).then(h => h.jsonValue()).catch(() => 'timeout');

          if (state !== 'ready') {
            const grund = invoiceApiFailed
              ? 'Apple-API lieferte einen Fehler'
              : `Beleg-Overlay ${state === 'gone' ? 'wurde geschlossen' : 'lud nicht fertig'}`;
            console.log(`❌ Beleg nicht abrufbar (${grund})`);
            errorCount++;
            failedOrders.push({ ...order, grund });
            continue;
          }
        }

        await page.waitForTimeout(2000); // Extra Zeit zum Rendern

        if (invoiceApiFailed) {
          console.log('❌ Beleg nicht abrufbar (Apple-API lieferte einen Fehler)');
          errorCount++;
          failedOrders.push({ ...order, grund: 'Apple-API lieferte einen Fehler' });
          continue;
        }

        const currentUrl = page.url();
        console.log(`   URL: ...${currentUrl.substring(Math.max(0, currentUrl.length - 50))}`);
        
        // Als PDF speichern
        const filename = sanitizeFilename(`${order.date}_Apple_${order.amount}EUR_${productName}_${order.orderId}.pdf`);
        const filepath = path.join(downloadPath, filename);
        
        console.log('💾 Speichere PDF...');
        console.log(`   Pfad: ${filepath}`);
        
        // Erst in eine temporaere Datei schreiben, damit ein misslungener
        // Versuch keinen bereits vorhandenen, gueltigen Beleg zerstoert.
        const tempPath = `${filepath}.part`;

        try {
          await page.pdf({
            path: tempPath,
            format: 'A4',
            printBackground: true,
            margin: { top: '10mm', right: '10mm', bottom: '10mm', left: '10mm' }
          });

          console.log('   ✓ PDF-Funktion ausgeführt');

          // Prüfe ob Datei existiert
          if (!fs.existsSync(tempPath)) {
            console.log('❌ FEHLER: PDF-Datei wurde nicht erstellt!');
            errorCount++;
            failedOrders.push({ ...order, grund: 'PDF wurde nicht erstellt' });
            continue;
          }

          // Prüfe ob PDF nicht leer ist
          const stats = fs.statSync(tempPath);
          console.log(`   ✓ Dateigröße: ${stats.size} bytes`);

          if (stats.size < 5000) {
            // Leeres PDF verwerfen - es saehe sonst wie ein gueltiger Beleg
            // aus und wuerde in der Buchhaltung fehlen, ohne aufzufallen.
            console.log(`⚠️  PDF scheint leer zu sein (${stats.size} bytes) - wird verworfen`);
            fs.unlinkSync(tempPath);
            errorCount++;
            failedOrders.push({ ...order, grund: `PDF blieb leer (${stats.size} bytes)` });
          } else {
            fs.renameSync(tempPath, filepath);
            console.log(`✅ Gespeichert: ${filename} (${Math.round(stats.size / 1024)}kb)`);
            successCount++;
          }
        } catch (pdfError) {
          if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
          console.log(`❌ PDF-Fehler: ${pdfError.message}`);
          errorCount++;
          failedOrders.push({ ...order, grund: `PDF-Fehler: ${pdfError.message}` });
        }

      } catch (error) {
        console.log(`❌ Fehler: ${error.message}`);
        errorCount++;
        failedOrders.push({ ...order, grund: error.message });
      }
    }
    
    // Zusammenfassung
    console.log('\n\n═══════════════════════════════════════');
    console.log('📊 ZUSAMMENFASSUNG');
    console.log('═══════════════════════════════════════');
    console.log(`✅ Erfolgreich: ${successCount}`);
    console.log(`❌ Fehler: ${errorCount}`);
    if (skippedCount > 0) {
      console.log(`↷ Übersprungen (schon vorhanden): ${skippedCount}`);
    }
    console.log(`📁 Gespeichert in: ${downloadPath}`);

    if (failedOrders.length > 0) {
      console.log('\nNicht geladen:');
      for (const f of failedOrders) {
        console.log(`  ${f.date} - ${f.amount}€ - ${f.orderId}`);
        console.log(`      ${f.grund}`);
      }
    }
    console.log('═══════════════════════════════════════\n');
    
  } catch (error) {
    console.error('\n❌ Kritischer Fehler:', error.message);
    console.error(error.stack);
  } finally {
    await browser.close();
  }
}

// CLI Parameter
const args = process.argv.slice(2);

if (args.includes('--help') || args.includes('-h')) {
  console.log(`
🍎 Apple Invoice Downloader v2
═══════════════════════════════════════

VERWENDUNG:
  node apple-invoice-downloader-v2.js [--year YYYY] [--since YYYY-MM-DD]

OPTIONEN:
  --year YYYY          Nur Rechnungen aus dem angegebenen Jahr laden
                       (Standard: ohne Filter – alle geladenen Einträge)
  --since YYYY-MM-DD   Nur Rechnungen ab diesem Datum (inklusive) laden
  --skip-existing      Belege überspringen, die schon als PDF vorliegen
                       (erkannt an der Bestellnummer im Dateinamen)
  --out DIR            Zielordner (Standard: downloads)

  Einträge, deren Datum sich nicht lesen lässt, werden von beiden
  Filtern durchgelassen statt verworfen.

BEISPIELE:
  node apple-invoice-downloader-v2.js --year 2024
  node apple-invoice-downloader-v2.js --since 2026-04-01

UNTERSCHIED ZU V1:
  - Sammelt ERST alle Bestellnummern
  - Lädt DANN jede einzeln direkt
  - Robuster, keine Race Conditions
  - Bessere Fehlerbehandlung

═══════════════════════════════════════
  `);
  process.exit(0);
}

// --year parsen (optional – ohne Flag kein Filter)
let targetYear = null;
const yearIdx = args.indexOf('--year');
if (yearIdx !== -1 && args[yearIdx + 1]) {
  const parsed = parseInt(args[yearIdx + 1], 10);
  if (!Number.isNaN(parsed) && parsed >= 2000 && parsed <= 2100) {
    targetYear = parsed;
  } else {
    console.error(`❌ Ungültiges Jahr: ${args[yearIdx + 1]}`);
    process.exit(1);
  }
}

// --since parsen (optional – ohne Flag kein Filter)
let since = null;
const sinceIdx = args.indexOf('--since');
if (sinceIdx !== -1 && args[sinceIdx + 1]) {
  const raw = args[sinceIdx + 1];
  const isValid = /^\d{4}-\d{2}-\d{2}$/.test(raw) && !Number.isNaN(Date.parse(raw));
  if (isValid) {
    since = raw;
  } else {
    console.error(`❌ Ungültiges Datum: ${raw} (erwartet: YYYY-MM-DD)`);
    process.exit(1);
  }
}

// --skip-existing: Belege, die schon als PDF vorliegen, nicht neu laden
const skipExisting = args.includes('--skip-existing');

// --out DIR: Zielordner statt ./downloads
const outIdx = args.indexOf('--out');
if (outIdx !== -1) {
  if (!args[outIdx + 1] || args[outIdx + 1].startsWith('--')) {
    console.error('❌ --out braucht einen Ordner');
    process.exit(1);
  }
  CONFIG.downloadDir = args[outIdx + 1];
}

// Start
console.log('Starte in 2 Sekunden...\n');
setTimeout(() => {
  main(targetYear, since, skipExisting).catch(console.error);
}, 2000);
