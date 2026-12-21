/* Torrek Scan — Motion
   Reine Zugabe: beobachtet die Oberfläche und bewegt sie. Kennt weder
   Scan, Sync, Warteschlange noch Speicher und schreibt dort nichts.
   Ohne diese Datei läuft die App unverändert.

   Abschalten:  <html data-motion="off">  oder
                localStorage["torrek-scan.motion"] = "off"
   prefers-reduced-motion schaltet alles ab, auch mitten im Betrieb.
   Bewegt werden nur transform, opacity und clip-path; nichts läuft dauerhaft. */
(function(){
  "use strict";
  const html=document.documentElement, app=document.getElementById("app"), dlg=document.getElementById("dlg");
  const wenig=matchMedia("(prefers-reduced-motion: reduce)");
  let aus=html.dataset.motion==="off";
  try{ aus=aus||localStorage.getItem("torrek-scan.motion")==="off"; }catch(e){}
  if(aus||wenig.matches||!app||!Element.prototype.animate) return;

  const maus=matchMedia("(hover: hover) and (pointer: fine)");
  const WEICH="cubic-bezier(.2,.8,.2,1)", FEDER="cubic-bezier(.34,1.5,.5,1)";
  const neu=(tag,klasse,eltern)=>{ const e=document.createElement(tag); e.className=klasse;
    e.setAttribute("aria-hidden","true"); eltern.appendChild(e); return e; };
  const ende=new AbortController(), nur={passive:true,signal:ende.signal};
  html.classList.add("motion");

  /* 1 · Hauptknopf: am Rechner magnetisch. Das Tippen (.95 + Zurückfedern) macht das CSS;
         iOS wertet :active nur mit einem touchstart-Listener aus. */
  addEventListener("touchstart",()=>{},nur);
  function magnet(x,y){
    app.querySelectorAll(".btn.primary,.btn.go").forEach(b=>{
      const r=b.getBoundingClientRect(), nah=!b.disabled&&x>r.left-36&&x<r.right+36&&y>r.top-36&&y<r.bottom+36;
      const mx=nah?Math.max(-8,Math.min(8,(x-r.left-r.width/2)*.05)):0;
      const my=nah?Math.max(-6,Math.min(6,(y-r.top-r.height/2)*.14)):0;
      b.style.setProperty("--mx",mx.toFixed(1)+"px"); b.style.setProperty("--my",my.toFixed(1)+"px");
    });
  }

  /* 2 · Spotlight-Rand: ein einziges Element wandert von Karte zu Karte. */
  const KARTEN=".readout,.total,.row,.arow,.photo";
  let spot=null;
  function licht(e){
    const k=e.target.closest&&e.target.closest(KARTEN);
    if(!k){ dunkel(); return; }
    if(!spot||spot.parentNode!==k){ if(spot) spot.remove(); spot=neu("i","mv-spot",k); spot.appendChild(document.createElement("b")); void spot.offsetWidth; }
    const r=k.getBoundingClientRect();
    spot.firstChild.style.transform="translate("+(e.clientX-r.left)+"px,"+(e.clientY-r.top)+"px)";
    spot.classList.add("an");
  }
  function dunkel(){ if(spot) spot.classList.remove("an"); }

  /* 9 · Eigener Zeiger, nur mit echter Maus. Im Dialog bleibt der normale. */
  let punkt=null, ring=null;
  function zeiger(e){
    if(!punkt){ punkt=neu("i","mv-punkt",document.body); ring=neu("i","mv-ring",document.body); }
    const imFeld=!!e.target.closest("input,dialog"), heiss=!!e.target.closest("button,.korr,.photo,.arow[onclick]");
    html.classList.toggle("mv-zeiger",!imFeld);
    const t="translate("+e.clientX+"px,"+e.clientY+"px)";
    punkt.style.transform=t; ring.style.transform=t+(heiss?" scale(1.45)":"");
  }

  let zug=null;
  addEventListener("pointermove",e=>{
    if(!zug) requestAnimationFrame(()=>{ const z=zug; zug=null; if(!z||aus||!z.target.isConnected) return;
      licht(z); if(z.pointerType==="mouse"&&maus.matches){ magnet(z.clientX,z.clientY); zeiger(z); } });
    zug=e;
  },nur);
  addEventListener("pointerdown",licht,nur);
  ["pointerup","pointercancel"].forEach(n=>addEventListener(n,e=>{ if(e.pointerType!=="mouse"){ zug=null; dunkel(); } },nur));
  html.addEventListener("pointerleave",()=>{ html.classList.remove("mv-zeiger"); dunkel(); magnet(-999,-999); },nur);

  /* 4 · Listen decken sich beim Scrollen gestaffelt auf. Das Hochzählen der Summe
         macht die App selbst (zaehlHoch beim Abschließen); im Archiv steht sie sofort richtig. */
  const auge=new IntersectionObserver(es=>{
    let i=0;
    es.forEach(e=>{ if(!e.isIntersecting) return; const el=e.target; auge.unobserve(el);
      if(!el.classList.contains("mv-warte")) return; el.classList.remove("mv-warte");
      el.animate([{opacity:0,transform:"translateY(22px) scale(.98)"},{opacity:1,transform:"none"}],
        {duration:420,delay:Math.min(i++,8)*45,easing:WEICH,fill:"backwards"}); });
  },{rootMargin:"0px 0px -4% 0px"});
  function aufdecken(){
    auge.disconnect();
    app.querySelectorAll(".row,.arow").forEach(el=>{ el.classList.add("mv-warte"); auge.observe(el); });
  }

  /* 7 · Treffer: Häkchen, Puls, ein kurzes Signal. Fehlscan: Wackeln, zwei lange. */
  const brumm=m=>{ try{ if(navigator.vibrate) navigator.vibrate(m); }catch(e){} };
  function treffer(){
    brumm(30);
    const o=neu("div","mv-ok",document.body);
    o.innerHTML='<i></i><svg viewBox="0 0 70 70"><path d="M15 37 L30 51 L56 21"/></svg>';
    o.firstChild.animate([{opacity:.8,transform:"scale(1)"},{opacity:0,transform:"scale(2.1)"}],{duration:620,easing:WEICH,fill:"both"});
    o.lastChild.animate([{clipPath:"inset(0 100% 0 0)"},{clipPath:"inset(0 0 0 0)"}],{duration:240,delay:70,easing:"ease-out",fill:"both"});
    o.animate([{opacity:0,transform:"scale(.6)"},{opacity:1,transform:"scale(1)",offset:.24,easing:"linear"},
      {opacity:1,transform:"scale(1)",offset:.74},{opacity:0,transform:"scale(.94)"}],{duration:700,easing:FEDER}).finished
      .then(()=>o.remove(),()=>o.remove());
  }
  function fehlscan(){
    brumm([90,80,90]);
    const s=app.querySelector(".stage"); if(!s) return;
    s.animate([0,-12,11,-9,7,-4,0].map(x=>({transform:"translateX("+x+"px)"})),{duration:440,easing:"ease-out"});
    const n=neu("i","mv-nein",s);
    n.animate([{opacity:1},{opacity:1,offset:.6},{opacity:0}],{duration:900}).finished.then(()=>n.remove(),()=>n.remove());
  }

  /* 5 + 11 · Kopfzeile wird kleiner, Knopf „nach oben" ab 500px.
     Er weicht aus, sobald ein Knopf der App unter ihm läge. */
  const hoch=neu("button","mv-oben",document.body);
  hoch.type="button"; hoch.textContent="↑"; hoch.setAttribute("aria-label","Nach oben"); hoch.inert=true;
  hoch.addEventListener("click",()=>scrollTo({top:0,behavior:"smooth"}));   /* 10 */
  let klein=false, steht=false;
  function lage(){
    steht=false; if(aus) return;
    const y=scrollY;
    if(klein?y<8:y>28){ klein=!klein; html.classList.toggle("kompakt",klein); }
    let zeig=y>=500;
    if(zeig){ const o=innerHeight-84, l=innerWidth/2-36, r=innerWidth/2+36;
      zeig=![...app.querySelectorAll(".btn")].some(b=>{ const q=b.getBoundingClientRect();
        return q.height&&q.bottom>o&&q.top<innerHeight&&q.right>l&&q.left<r; }); }
    if(hoch.inert===zeig){ hoch.classList.toggle("an",zeig); hoch.inert=!zeig;
      zeig?hoch.removeAttribute("aria-hidden"):hoch.setAttribute("aria-hidden","true"); }
  }
  const messen=()=>{ if(!steht){ steht=true; requestAnimationFrame(lage); } };
  addEventListener("scroll",messen,nur); addEventListener("resize",messen,nur);

  /* 8 · Dialog: Öffnen macht das CSS, beim Schließen blendet eine Kopie aus. */
  const dw=new MutationObserver(()=>{
    if(dlg.open) return;
    const k=neu("div","mv-dlg",document.body);
    [...dlg.children].forEach(c=>k.appendChild(c.cloneNode(true)));
    k.querySelectorAll("input").forEach(i=>{ i.value=document.getElementById("dlgin").value; });
    k.querySelectorAll("[id]").forEach(i=>i.removeAttribute("id")); k.inert=true;
    k.animate([{opacity:1,transform:"none",clipPath:"inset(0 0 0 0 round 28px)"},
      {opacity:0,transform:"translateY(14px) scale(.96)",clipPath:"inset(10% 6% 10% 6% round 28px)"}],
      {duration:170,easing:"ease-in"}).finished.then(()=>k.remove(),()=>k.remove());
  });
  if(dlg) dw.observe(dlg,{attributes:true,attributeFilter:["open"]});

  /* Ein Beobachter für alles, was die App von sich aus zeigt. */
  const mo=new MutationObserver(ms=>{
    let gebaut=false;
    for(const m of ms){
      if(m.type==="childList"){ if(m.target===app) gebaut=true; continue; }
      if(m.target===app){ if(app.classList.contains("scanfehler")){ app.classList.remove("scanfehler"); fehlscan(); } }
      else if(m.target.matches(".stage.hit")&&!/\bhit\b/.test(m.oldValue||"")) treffer();
    }
    if(gebaut){
      if(app.classList.contains("wechsel")){            // echter Screenwechsel, kein Tastendruck
        aufdecken();
        if(scrollY>0) scrollTo({top:0,behavior:"smooth"});   /* 10 · neuer Screen beginnt oben */
      }
      messen();
    }
  });
  mo.observe(app,{childList:true,subtree:true,attributes:true,attributeFilter:["class"],attributeOldValue:true});
  if(app.children.length) aufdecken();

  wenig.addEventListener("change",()=>{
    if(!wenig.matches) return;
    aus=true; ende.abort(); mo.disconnect(); dw.disconnect(); auge.disconnect();
    document.querySelectorAll(".mv-warte").forEach(e=>e.classList.remove("mv-warte"));
    document.querySelectorAll(".mv-spot,.mv-ok,.mv-nein,.mv-oben,.mv-punkt,.mv-ring,.mv-dlg").forEach(e=>e.remove());
    html.classList.remove("motion","kompakt","mv-zeiger");
  });
})();
