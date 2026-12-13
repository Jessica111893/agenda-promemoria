import admin from "firebase-admin";
import { calcolaNotifiche, inSilenzio, extraNotifica } from "./logica.mjs";

const chiave = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
admin.initializeApp({ credential: admin.credential.cert(chiave) });
const db = admin.firestore();
const messaggi = admin.messaging();

const MAX_ARCHIVIO = 500;  // quante notifiche già inviate ricordare

// Ora attuale in Italia, come numero (data e ora "da orologio")
function oraItalia() {
    const p = new Intl.DateTimeFormat("sv-SE", {
        timeZone: "Europe/Rome",
        year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", second: "2-digit",
        hour12: false
    }).format(new Date());
    return Date.parse(p.replace(" ", "T") + "Z");
}

// Legge dal database promemoria, appuntamenti e compleanni dell'utente (o dello spazio condiviso)
async function leggiDati(uid) {
    const imp = await db.doc("utenti/" + uid + "/dati/impostazioni").get();
    const spazio = imp.exists ? imp.data().spazio : null;
    const percorso = spazio
        ? "spazi/" + spazio + "/dati/principale"
        : "utenti/" + uid + "/dati/principale";
    const dati = await db.doc(percorso).get();
    const leggi = (nome) => {
        if (!dati.exists) return [];
        try { const v = JSON.parse(dati.data()[nome] || "[]"); return Array.isArray(v) ? v : []; } catch (e) { return []; }
    };
    // Quali notifiche vuole questa persona: sono scelte nell'app e salvate nel suo spazio personale
    let tipi = {};
    let vacanzaFino = "";
    let prova = 0, diario = [], telefoniPrima = "";   // (29/11) «Mandami una prova» e diario delle notifiche inviate
    try {
        const pers = await db.doc("utenti/" + uid + "/dati/principale").get();
        if (pers.exists && typeof pers.data().notificheTipi === "string") tipi = JSON.parse(pers.data().notificheTipi) || {};
        if (pers.exists && typeof pers.data().vacanzaFino === "string") vacanzaFino = pers.data().vacanzaFino;
        if (pers.exists && typeof pers.data().notificaProva === "number") prova = pers.data().notificaProva;
        if (pers.exists && Array.isArray(pers.data().notificheDiario)) diario = pers.data().notificheDiario;
        if (pers.exists && typeof pers.data().notificheTelefoni === "string") telefoniPrima = pers.data().notificheTelefoni;
    } catch (e) { tipi = {}; }
    // "Solo per me": gli impegni privati dell'altra persona non arrivano
    // e nemmeno quelli della sua agenda personale ("La mia agenda"): arrivano solo i tuoi e quelli di coppia
    const diAltri = (x) => !!x && x.coppia === false && !!x.daUid && x.daUid !== uid;
    let appuntamenti = leggi("appuntamenti").filter((a) => (!a || !a.soloDi || a.soloDi === uid) && !diAltri(a));
    // Impegni che si ripetono: si preparano la prossima volta e quella dopo (per gli avvisi del giorno prima)
    const oggiR = new Date(adesso).toISOString().slice(0, 10);
    const isoR = (d) => d.toISOString().slice(0, 10);
    function ripete(a, iso) {
        if (iso < a.data || (a.ripetiFino && iso > a.ripetiFino)) return false;
        const d0 = new Date(a.data + "T12:00:00Z"), d = new Date(iso + "T12:00:00Z");
        if (a.ripeti === "giorno") return true;
        if (a.ripeti === "settimana") return d.getUTCDay() === d0.getUTCDay();
        if (a.ripeti === "mese") return d.getUTCDate() === d0.getUTCDate();
        if (a.ripeti === "anno") return d.getUTCDate() === d0.getUTCDate() && d.getUTCMonth() === d0.getUTCMonth();
        return false;
    }
    const espansi = [];
    appuntamenti.forEach((a) => {
        if (!a || !a.ripeti || !a.data) { espansi.push(a); return; }
        const d = new Date(oggiR + "T12:00:00Z");
        let trovati = 0;
        for (let i = 0; i < 400 && trovati < 2; i++) {
            const iso = isoR(d);
            if (ripete(a, iso)) { espansi.push(Object.assign({}, a, { data: iso })); trovati++; }
            d.setUTCDate(d.getUTCDate() + 1);
        }
    });
    appuntamenti = espansi;
    // Modalità vacanza: niente impegni di Lavoro e niente riepiloghi di mattina e sera
    const oggiIt = new Date(adesso).toISOString().slice(0, 10);
    if (vacanzaFino && oggiIt <= vacanzaFino) {
        appuntamenti = appuntamenti.filter((a) => !a || !/lavoro/i.test(String(a.categoria || "")));
        tipi = Object.assign({}, tipi, { mattina: false, sera: false });
        console.log("In vacanza fino al", vacanzaFino);
    }
    // messaggi che l'app ha già notificato perché era aperta
    let avvisati = [];
    try {
        const p = await db.doc("utenti/" + uid + "/dati/principale").get();
        const v = JSON.parse((p.exists && p.data().messaggiAvvisati) || "[]");
        if (Array.isArray(v)) avvisati = v;
    } catch (e) { avvisati = []; }
    // biglietti della Bacheca scritti dall'altra persona nelle ultime 6 ore
    const ora = Date.now();
    const messaggi = leggi("bacheca").filter((m) => m && m.testo && m.daUid && m.daUid !== uid && ora - Number(m.quando || 0) < 6 * 3600 * 1000
        && !avvisati.includes(m.id) && !(m.letto || []).includes(uid));
    // pensierini lasciati dall'altra persona nelle ultime 6 ore
    const pensierini = leggi("biglietti").filter((b) => b && b.testo && b.daUid && b.daUid !== uid && ora - Number(b.quando || 0) < 6 * 3600 * 1000);
    const lavagna = leggi("lavagna").filter((d) => d && d.id && d.daUid && d.daUid !== uid && ora - Number(d.quando || 0) < 6 * 3600 * 1000 && !(d.visto && d.visto[uid])).map((d) => ({ id: d.id, da: d.da, quando: d.quando }));   // (3/12) senza l'immagine
    const dado = leggi("dado").filter((d) => d && d.id && d.daUid && d.daUid !== uid && !d.fatta && ora - Number(d.quando || 0) < 6 * 3600 * 1000 && !(d.visto && d.visto[uid])).map((d) => ({ id: d.id, da: d.da, e: d.e, t: d.t }));   // (9/12) dado delle coccole
    // (12/12) 🔔 chiamate di casa dell'altra persona («È pronto!»): valgono mezz'ora, se non le ha già viste nell'app
    const chiamate = leggi("chiamate").filter((d) => d && d.id && d.daUid && d.daUid !== uid && ora - Number(d.quando || 0) < 30 * 60 * 1000 && !(d.visto && d.visto[uid])).map((d) => ({ id: d.id, da: d.da, e: d.e, t: d.t }));
    // (13/12) 📌 post-it attaccati dall'altra persona nella Bacheca di Casa (ultime 6 ore), se non li ha già visti nell'app
    const postit = leggi("postitCasa").filter((d) => d && d.id && d.testo && d.daUid && d.daUid !== uid && ora - Number(d.quando || 0) < 6 * 3600 * 1000 && !(d.visto && d.visto[uid])).map((d) => ({ id: d.id, da: d.da, testo: d.testo, entro: d.entro || "" }));
    // (9/12) 🌸 il ciclo: il mio (dal mio spazio personale) e, per l'avviso «coccole extra», quello dell'altra persona.
    // Sta solo negli spazi personali: all'altra persona arriva un messaggio senza date.
    const leggiCiclo = async (u) => { try { const p = await db.doc("utenti/" + u + "/dati/principale").get(); const v = JSON.parse((p.exists && p.data().ciclo) || "{}"); return v && typeof v === "object" ? v : {}; } catch (e) { return {}; } };
    const cicloMio = await leggiCiclo(uid);
    // (13/12) 📔 il mio calendario segreto: solo dal mio spazio personale (l'altra persona non lo vede né ne riceve avvisi)
    let calMio = [];
    try { const p = await db.doc("utenti/" + uid + "/dati/principale").get(); const v = JSON.parse((p.exists && p.data().calMio) || "[]"); if (Array.isArray(v)) calMio = v.filter((a) => a && a.data && a.titolo); } catch (e) { calMio = []; }
    const cicliAltri = [];
    if (spazio) {
        let pr = {}; try { pr = JSON.parse(dati.exists ? dati.data().profili || "{}" : "{}") || {}; } catch (e) { pr = {}; }
        for (const u of Object.keys(pr)) if (u !== uid) { const c = await leggiCiclo(u); if (Array.isArray(c.cicli) && c.cicli.length) cicliAltri.push({ uid: u, nome: (pr[u] && pr[u].nome) || "", ciclo: c }); }
    }
    const alberello = leggi("alberello").filter((p) => p && p.id && p.daUid && p.daUid !== uid && ora - Number(p.quando || 0) < 6 * 3600 * 1000).map((p) => ({ id: p.id, da: p.da, anno: p.anno, quando: p.quando }));   // (5/12) senza il contenuto: è una sorpresa
    // faccende di casa: nuove o appena fatte dall'altra persona (nelle ultime 6 ore)
    const sei = 6 * 3600 * 1000;
    const faccende = leggi("faccende");
    const faccendeNuove = faccende.filter((f) => f && f.testo && f.id && f.daUid && f.daUid !== uid && ora - Number(f.creata || 0) < sei);
    const faccendeFatte = [];
    faccende.forEach((f) => {
        if (!f || !f.testo || !f.id || !f.fatteAlle || !f.fatte) return;
        Object.keys(f.fatteAlle).forEach((k) => {
            const chi = f.fatte[k], q = Number(f.fatteAlle[k]);
            if (chi && chi !== uid && ora - q < sei) faccendeFatte.push({ id: f.id, testo: f.testo, quando: q, da: (f.fatteDa || {})[k] || "" });
        });
    });
    // lettere a tempo: arrivano a chi le riceve (chi usa l'agenda da solo riceve anche le sue)
    const lettere = leggi("lettere").filter((l) => l && (!spazio || l.daUid !== uid));
    const rinnovi = leggi("rinnovi");
    // (29/11) raccolta differenziata: { sere: { "3": ["plastica"] }, fatte: { "2026-12-02": uid } } (è un oggetto, non una lista)
    let raccolta = {};
    try { const v = JSON.parse(dati.exists ? dati.data().raccolta || "{}" : "{}"); if (v && typeof v === "object" && !Array.isArray(v)) raccolta = v; } catch (e) { raccolta = {}; }
    // (29/11) buoni di coppia: regalati a te o usati (quelli che avevi regalato tu), nelle ultime 6 ore. Solo con l'agenda in due.
    const buoni = leggi("buoni");
    const buoniNuovi = spazio ? buoni.filter((b) => b && b.id && b.testo && b.daUid && b.daUid !== uid && !b.usato && ora - Number(b.creato || 0) < sei) : [];
    const buoniUsati = spazio ? buoni.filter((b) => b && b.id && b.testo && b.daUid === uid && b.usato && ora - Number(b.usato) < sei) : [];
    // faccende con i giorni e "🔔 Ricordamelo": avviso la mattina del loro giorno
    const faccendeRicorda = faccende.filter((f) => f && f.ricorda && Array.isArray(f.giorni) && f.giorni.length);
    // budget del mese (è un numero, non una lista) e spese: per l'avviso del budget e il riepilogo della domenica
    let budget = 0;
    try { budget = Number(JSON.parse(dati.exists ? dati.data().budget || "0" : "0")) || 0; } catch (e) { budget = 0; }
    return { promemoria: leggi("promemoria").filter((p) => !diAltri(p)), appuntamenti, compleanni: leggi("compleanni"), messaggi, pensierini, faccendeNuove, faccendeFatte, faccende: faccendeRicorda, faccendeTutte: faccende, spese: leggi("spese"), budget, rinnovi, lettere, speseFisse: leggi("speseFisse"), buoniNuovi, buoniUsati, raccolta, spesa: leggi("spesa"), lavagna, alberello, dado, chiamate, postit, calMio, cicloMio, cicliAltri, tipi, prova, diario, telefoniPrima };
}

const adesso = oraItalia();
console.log("Ora in Italia:", new Date(adesso).toISOString().replace("T", " ").slice(0, 16));

const dispositivi = await db.collectionGroup("dispositivi").get();
const perUtente = {};
dispositivi.forEach((d) => {
    const uid = d.ref.parent.parent.id;
    (perUtente[uid] = perUtente[uid] || []).push(d);
});

let inviate = 0;

// (29/11) i telefoni che ricevono le notifiche, tuoi e dell'altra persona: l'app mostra da quanto non si fanno vivi
const spazioDi = {};
for (const uid of Object.keys(perUtente)) {
    try { const s = await db.doc("utenti/" + uid + "/dati/impostazioni").get(); spazioDi[uid] = s.exists ? s.data().spazio || "" : ""; } catch (e) { spazioDi[uid] = ""; }
}
function tipoTelefono(x) {
    if (x.tipo === "app") return "App Android";
    const ua = String(x.dispositivo || "");
    return /iPhone|iPad/.test(ua) ? "iPhone" : /Android/.test(ua) ? "Chrome sul telefono" : /Windows|Macintosh|Linux|CrOS/.test(ua) ? "Computer" : "Browser";
}
function telefoniDi(uid) {
    const chi = Object.keys(perUtente).filter((u) => u === uid || (spazioDi[uid] && spazioDi[u] === spazioDi[uid]));
    const l = [];
    chi.forEach((u) => perUtente[u].forEach((d) => { const x = d.data() || {}; l.push({ a: u === uid ? 0 : 1, t: tipoTelefono(x), u: Math.floor(Number(x.aggiornato || 0) / 3600000) * 3600000 }); }));
    return JSON.stringify(l.sort((p, q) => p.a - q.a || q.u - p.u));
}

for (const uid of Object.keys(perUtente)) {
    const dati = await leggiDati(uid);
    const telefoni = telefoniDi(uid);
    if (telefoni !== dati.telefoniPrima) {
        try { await db.doc("utenti/" + uid + "/dati/principale").set({ notificheTelefoni: telefoni }, { merge: true }); } catch (e) { console.error("Telefoni:", e.message); }
    }
    const refArchivio = db.doc("utenti/" + uid + "/server/inviati");
    const arch = await refArchivio.get();
    const giaInviati = new Set(arch.exists ? arch.data().chiavi || [] : []);

    let daInviare = [];
    // (29/11) «Mandami una prova» dall'app: parte subito, anche nelle ore di silenzio (se chiesta negli ultimi 15 minuti)
    if (dati.prova && Date.now() - dati.prova < 15 * 60000 && !giaInviati.has("prova|" + dati.prova)) {
        const alle = new Intl.DateTimeFormat("it-IT", { timeZone: "Europe/Rome", hour: "2-digit", minute: "2-digit", second: "2-digit" }).format(new Date(dati.prova));
        const sec = Math.max(1, Math.round((Date.now() - dati.prova) / 1000));
        daInviare.push({ chiave: "prova|" + dati.prova, titolo: "🔔 Prova riuscita", corpo: "Chiesta alle " + alle + ", partita dopo " + (sec < 120 ? sec + " secondi" : Math.round(sec / 60) + " minuti") + ". Le notifiche funzionano!", tag: "prova|" + dati.prova });
    }
    // ore di silenzio: non si manda niente, le notifiche ancora valide partono dopo
    if (inSilenzio(dati.tipi, adesso)) console.log("Ore di silenzio per", uid);
    else daInviare = daInviare.concat(calcolaNotifiche({ ...dati, adesso, giaInviati }));
    if (daInviare.length === 0) continue;
    const nuoveRighe = [];   // per il diario

    for (const n of daInviare) {
        // (29/11) si segna «inviata» solo se è arrivata ad almeno un telefono, o se i telefoni non esistono più:
        // con un errore passeggero (rete, server occupato) si riprova al giro dopo, invece di perderla
        let arrivata = false, passeggero = false, ok = 0, ko = 0;
        for (const d of perUtente[uid]) {
            try {
                await messaggi.send({
                    token: d.id,
                    data: { titolo: n.titolo, corpo: n.corpo, tag: n.tag, ...extraNotifica(n, adesso) },
                    webpush: { headers: { Urgency: "high", TTL: "3600" } },
                    android: { priority: "high", ttl: 3600 * 1000 }
                });
                inviate++; arrivata = true; ok++;
                console.log("Inviato:", n.titolo, "-", n.corpo.replace(/\n/g, " / "));
            } catch (e) {
                console.error("Errore invio:", e.code || e.message); ko++;
                if (e.code === "messaging/registration-token-not-registered" ||
                    e.code === "messaging/invalid-registration-token") {
                    await d.ref.delete();
                } else passeggero = true;
            }
        }
        if (arrivata || !passeggero) { giaInviati.add(n.chiave); (n.anche || []).forEach((k) => giaInviati.add(k)); }
        else console.log("Riprovo al prossimo giro:", n.titolo);
        if (ok || !dati.diario.concat(nuoveRighe).some((r) => r.k === n.chiave && !r.ok)) nuoveRighe.push({ q: Date.now(), k: n.chiave, t: n.titolo, c: String(n.corpo || "").split("\n")[0].slice(0, 80), ok, ko });   // un fallimento che si ripete si annota una volta
    }
    // (29/11) diario delle ultime 30 notifiche inviate: l'app lo mostra in Impostazioni › Notifiche
    try { await db.doc("utenti/" + uid + "/dati/principale").set({ notificheDiario: dati.diario.concat(nuoveRighe).slice(-30) }, { merge: true }); }
    catch (e) { console.error("Diario:", e.message); }

    await refArchivio.set({ chiavi: Array.from(giaInviati).slice(-MAX_ARCHIVIO) });
}

console.log("Fatto. Notifiche inviate:", inviate);
