
(function(){
"use strict";

var APP_VERSION="1.1.1";
var pendingServiceWorker=null;
var updateReloading=false;
var preparedShareCache={};
var editingRelocationId="";
var editingNewRecordId="";
var RECORD_KEY="rss_records_v3";
var CONFIG_KEY="rss_config_v4";
var workResetGeneration=0;

var UNIT_OPTIONS={
  "OSN6800/9800 UPS":["12DCP","13DCP","12LSX","14LSX","15LSC","17LSC","19LSC","15LTX","17LTX","12LOG","11LOA","12TMX"],
  "OSN9800 M12":["G2DCP","G1M504","G1M520","G1M210","G3MA08G1"]
};
function fillUnitSelect(categoryId,unitId,selected){
  var category=clean($(categoryId).value),unit=$(unitId),items=UNIT_OPTIONS[category]||[];
  unit.innerHTML="";
  var first=document.createElement("option");first.value="";first.textContent=category?"유니트명을 선택하세요":"먼저 장비 카테고리를 선택하세요";unit.appendChild(first);
  items.forEach(function(name){var opt=document.createElement("option");opt.value=name;opt.textContent=name;unit.appendChild(opt);});
  unit.disabled=!category;if(selected&&items.indexOf(selected)>=0)unit.value=selected;
}
function populateUnitNames(selected){fillUnitSelect("unitCategory","unitName",selected);}
function populateRelocationUnitNames(selected){fillUnitSelect("relocationUnitCategory","relocationUnitName",selected);}

var state={
  workMode:"", started:false, ring:"", office:"", skipRack:false, skipShelf:false,
  rack:"", shelf:"", slot:"", stage:"rack", records:[],
  scanner:null, stream:null, scanning:false, scanMode:"auto", torchOn:false, cameraCapabilities:null, editingStage:null,
  decodeBusy:false, animationId:0, frameIndex:0, lastDecodeAt:0,
  scanLocked:false, lastDecodedValue:"", lastDecodedAt:0,
  zxingReadyPromise:null, nativeDetector:null, nativeDetectors:{}, detectorFormats:[], decodeAttempts:0, decodeErrors:0, lastDecodeError:"",
  regionIndex:0, variantIndex:0,
  videoDevices:[], selectedCameraId:"", autoSelectedCameraId:"", candidateVotes:{}, candidateWindowMs:1800, requiredVotes:2,
  quality:{brightness:0,sharpness:0,lastChecked:0}, qualityCanvas:null, focusPending:false, autoFocusTimer:0, autoFocusSupported:false, autoFocusEnabled:true,
  androidBlurCount:0, androidFocusKickCount:0, lastAndroidFocusKick:0,
  performanceProfile:"balanced", scanStartedAt:0, fastMissSince:0, decodeTimes:[], lastFrameSignature:null, lastFrameSignatureAt:0, nativeHit:null, zxingHit:null, autoCanvases:{}, preciseCopyCanvas:null
};

function $(id){return document.getElementById(id);}
function show(id){$(id).classList.remove("hidden");}
function hide(id){$(id).classList.add("hidden");}
function text(id,v){$(id).textContent=v;}
function clean(v){return String(v||"").trim();}
function esc(v){return String(v||"").replace(/[&<>"']/g,function(c){return({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c];});}
function toast(msg){
  text("toast",msg);show("toast");
  clearTimeout(toast.t);toast.t=setTimeout(function(){hide("toast");},2600);
}
function vibrate(){if(navigator.vibrate)navigator.vibrate([60,40,60]);}

function normalizeDecodedValue(v){
  return clean(v).replace(/[\u0000-\u001F\u007F]/g,"").trim();
}
function formatFamily(format){
  var f=String(format||"").toLowerCase().replace(/[^a-z0-9]/g,"");
  if(/qr/.test(f))return "qr";
  if(/datamatrix/.test(f))return "datamatrix";
  if(/code128/.test(f))return "code128";
  if(/code39/.test(f))return "code39";
  if(/code93/.test(f))return "code93";
  if(/ean|upc|isbn/.test(f))return "eanupc";
  if(/itf/.test(f))return "itf";
  return f||"unknown";
}
function candidateKey(value,format){return normalizeDecodedValue(value)+"|"+formatFamily(format);}
function resetCandidates(){state.candidateVotes={};text("candidateStatus","동일한 값이 반복 인식되면 자동 확정합니다.");$("candidateStatus").className="candidate-status";}
function registerCandidate(result){
  var value=normalizeDecodedValue(result&&result.text),format=result&&result.format||"Barcode/QR";
  if(!value)return false;
  var now=Date.now(),key=candidateKey(value,format),cfg=profileConfig(),votes=state.candidateVotes[key]||[];
  votes=votes.filter(function(v){return now-v.at<=cfg.confirmWindow;});
  if(!votes.some(function(v){return v.attempt===state.decodeAttempts;}))votes.push({at:now,attempt:state.decodeAttempts,engine:result.engine||""});
  state.candidateVotes[key]=votes;
  Object.keys(state.candidateVotes).forEach(function(k){state.candidateVotes[k]=state.candidateVotes[k].filter(function(v){return now-v.at<=cfg.confirmWindow;});if(!state.candidateVotes[k].length)delete state.candidateVotes[k];});
  var dual=state.nativeHit&&state.zxingHit&&state.nativeHit.value===value&&state.zxingHit.value===value&&Math.abs(state.nativeHit.at-state.zxingHit.at)<750;
  var required=dual?1:2;
  text("candidateStatus",dual?"네이티브·ZXing 교차 확인 · 즉시 확정":"후보 "+value+" · "+votes.length+"/"+required+"프레임 일치");$("candidateStatus").className="candidate-status confirming";
  if(dual||votes.length>=required){$("candidateStatus").className="candidate-status confirmed";return true;}
  return false;
}

function analyzeFrameQuality(video){
  var now=performance.now();if(now-state.quality.lastChecked<500)return;state.quality.lastChecked=now;
  var c=state.qualityCanvas||(state.qualityCanvas=document.createElement("canvas")),w=160,h=120;c.width=w;c.height=h;
  var x=c.getContext("2d",{willReadFrequently:true});x.drawImage(video,0,0,w,h);var d=x.getImageData(0,0,w,h).data;
  var sum=0,edge=0,count=w*h;for(var i=0;i<d.length;i+=4)sum=(sum+d[i]+d[i+1]+d[i+2]);
  var brightness=sum/(count*3);for(var yy=1;yy<h;yy++){for(var xx=1;xx<w;xx++){var a=(yy*w+xx)*4,b=(yy*w+xx-1)*4,u=((yy-1)*w+xx)*4;var g=(d[a]+d[a+1]+d[a+2])/3;edge+=Math.abs(g-(d[b]+d[b+1]+d[b+2])/3)+Math.abs(g-(d[u]+d[u+1]+d[u+2])/3);}}
  var sharpness=edge/(count*2);state.quality={brightness:brightness,sharpness:sharpness,lastChecked:now};
  var msg,cls="quality-status good";
  if(brightness<55){
    msg="조명이 부족합니다. 조명을 켜거나 밝은 방향으로 이동하세요.";cls="quality-status warn";
    text("shootingTipText",state.cameraCapabilities&&state.cameraCapabilities.caps&&state.cameraCapabilities.caps.torch?"조명이 너무 어둡습니다. 카메라 조명을 켜주세요.":"조명이 너무 어둡습니다. 밝은 곳으로 이동해 주세요.");show("shootingTip");
  }
  else if(brightness>225){msg="반사가 강합니다. 단말을 약간 기울여 주세요.";cls="quality-status warn";}
  else if(sharpness<7){msg="초점이 흐립니다. 잠시 고정하거나 초점 다시 맞춤을 누르세요.";cls="quality-status warn";}
  else msg="영상 품질 양호 · 밝기 "+Math.round(brightness)+" · 선명도 "+sharpness.toFixed(1);
  if(brightness>=55)hide("shootingTip");
  text("qualityStatus",msg);$("qualityStatus").className=cls;
}

function openScannerModal(){
  show("scannerModal");
  document.documentElement.classList.add("scan-open");
  document.body.classList.add("scan-open");
  text("scannerStage",stageLabel(state.stage)+" 스캔");
}
function closeScannerModal(){
  hide("scannerModal");
  hide("shootingTip");
  document.documentElement.classList.remove("scan-open");
  document.body.classList.remove("scan-open");
  state.torchOn=false;
}
function setScannerStatus(message,type){
  var el=$("scannerStatus");
  el.textContent=message;
  el.className="scanner-status"+(type?" "+type:"");
}
function fastFormats(){
  if(state.scanMode==="barcode")return ["Code128","Code39","Code93","ITF","EAN13","EAN8","UPCA","UPCE"];
  if(state.scanMode==="qr")return ["QRCode","DataMatrix"];
  if(state.scanMode==="small")return ["QRCode","MicroQRCode","RMQRCode","DataMatrix","Code128","Code39"];
  return ["Code128","Code39","QRCode","DataMatrix"];
}
function preciseFormats(){
  if(state.scanMode==="barcode")return [
    "Codabar","Code39","Code39Std","Code39Ext","Code32","PZN","Code93","Code128",
    "ITF","ITF14","DataBar","DataBarOmni","DataBarStk","DataBarStkOmni","DataBarLtd",
    "DataBarExp","DataBarExpStk","EANUPC","EAN13","EAN8","EAN5","EAN2","ISBN","UPCA","UPCE",
    "Telepen","TelepenAlpha","TelepenNumeric","DXFilmEdge"
  ];
  if(state.scanMode==="qr")return [
    "QRCode","QRCodeModel1","QRCodeModel2","MicroQRCode","RMQRCode","DataMatrix",
    "Aztec","AztecCode","AztecRune","PDF417","CompactPDF417","MicroPDF417","MaxiCode"
  ];
  if(state.scanMode==="small")return [
    "QRCode","QRCodeModel1","QRCodeModel2","MicroQRCode","RMQRCode","DataMatrix",
    "Code128","Code39","Code93","ITF","EAN13","EAN8","UPCA","UPCE"
  ];
  return [
    "QRCode","QRCodeModel1","QRCodeModel2","MicroQRCode","RMQRCode","DataMatrix",
    "Code128","Code39","Code93","ITF","ITF14","EANUPC","EAN13","EAN8","UPCA","UPCE"
  ];
}
function activeFormats(){return preciseFormats();}
function profileConfig(){
  if(state.performanceProfile==="fast")return {interval:42,preciseAfter:260,preciseEvery:3,qualitySkip:false,maxFastWidth:1024,confirmWindow:1250};
  if(state.performanceProfile==="accurate")return {interval:78,preciseAfter:140,preciseEvery:1,qualitySkip:true,maxFastWidth:1280,confirmWindow:1800};
  return {interval:52,preciseAfter:190,preciseEvery:2,qualitySkip:false,maxFastWidth:1152,confirmWindow:1450};
}

function nativeFormatsForMode(){
  var all=state.detectorFormats||[];
  if(state.scanMode==="barcode")return all.filter(function(f){return !/qr|aztec|data_matrix|pdf417/i.test(f);});
  if(state.scanMode==="qr")return all.filter(function(f){return /qr|aztec|data_matrix|pdf417/i.test(f);});
  return all.slice();
}

function scanRegion(width,height){
  if(state.scanMode==="barcode"){
    return {width:Math.floor(width*.94),height:Math.max(120,Math.floor(height*.28))};
  }
  if(state.scanMode==="qr"){
    var side=Math.floor(Math.min(width*.86,height*.66));
    return {width:side,height:side};
  }
  if(state.scanMode==="small"){
    return {width:Math.floor(width*.54),height:Math.floor(height*.36)};
  }
  /* 자동 모드는 넓은 영역을 검사해 QR와 1D를 모두 포착 */
  return {width:Math.floor(width*.94),height:Math.floor(height*.62)};
}
function activeScanRect(video){
  var vw=video.videoWidth,vh=video.videoHeight,frame=$("scanOverlay")&&$("scanOverlay").querySelector(".scan-frame");
  try{
    var videoBox=video.getBoundingClientRect(),frameBox=frame&&frame.getBoundingClientRect();
    if(videoBox.width>0&&videoBox.height>0&&frameBox&&frameBox.width>0&&frameBox.height>0){
      var coverScale=Math.max(videoBox.width/vw,videoBox.height/vh);
      var visibleWidth=videoBox.width/coverScale,visibleHeight=videoBox.height/coverScale;
      var cropX=(vw-visibleWidth)/2,cropY=(vh-visibleHeight)/2;
      var x=cropX+(frameBox.left-videoBox.left)/coverScale;
      var y=cropY+(frameBox.top-videoBox.top)/coverScale;
      var w=frameBox.width/coverScale,h=frameBox.height/coverScale;
      var inset=Math.max(2,Math.min(w,h)*.015);
      x+=inset;y+=inset;w-=inset*2;h-=inset*2;
      x=Math.max(0,Math.min(vw-1,x));y=Math.max(0,Math.min(vh-1,y));
      w=Math.max(40,Math.min(vw-x,w));h=Math.max(40,Math.min(vh-y,h));
      return {name:"스캔영역",x:Math.floor(x),y:Math.floor(y),w:Math.floor(w),h:Math.floor(h)};
    }
  }catch(e){console.warn("scan frame mapping fallback",e);}
  var size=scanRegion(vw,vh);
  return {name:"스캔영역",x:Math.floor((vw-size.width)/2),y:Math.floor((vh-size.height)/2),w:size.width,h:size.height};
}
function updateModeUI(){
  document.querySelectorAll(".scan-mode").forEach(function(btn){
    btn.classList.toggle("active",btn.dataset.mode===state.scanMode);
  });
  var overlay=$("scanOverlay");
  overlay.className="scan-overlay "+state.scanMode+"-mode";
  text("scanGuideText",state.scanMode==="barcode"
    ?"바코드 막대가 수평이 되도록 가로 프레임에 크게 맞춰 주세요."
    :state.scanMode==="qr"
      ?"QR 코드 전체 모서리가 사각 프레임 안에 들어오게 맞춰 주세요."
      :state.scanMode==="small"
        ?"작은 코드가 중앙 프레임을 가득 채우도록 확대하고 초점을 기다려 주세요."
        :"코드 하나를 화면 중앙에 크게 맞춰 주세요.");
}
function updateFocusControl(supported,busy){
  var btn=$("focusBtn");if(!btn)return;
  var enabled=!!state.autoFocusEnabled;
  btn.classList.toggle("control-active",enabled);btn.classList.toggle("control-busy",!!busy);
  btn.setAttribute("aria-pressed",enabled?"true":"false");
  btn.innerHTML='<span class="toggle-icon" aria-hidden="true">'+(busy?"◌":"◎")+'</span><b>'+(busy?"초점 설정 중":"자동 초점")+'</b><span class="control-switch" aria-hidden="true"><i></i></span>';
}
function updateTorchControl(){
  var btn=$("torchBtn");if(!btn)return;
  btn.classList.toggle("torch-active",!!state.torchOn);btn.setAttribute("aria-pressed",state.torchOn?"true":"false");
  btn.innerHTML='<span class="toggle-icon" aria-hidden="true">ϟ</span><b>카메라 조명</b><span class="control-switch" aria-hidden="true"><i></i></span>';
}
function setupCameraControls(){
  hide("torchBtn");hide("zoomWrap");hide("quickZoom");state.cameraCapabilities=null;
  try{
    var track=state.stream&&state.stream.getVideoTracks()[0];
    if(!track)return;
    var caps=track.getCapabilities?track.getCapabilities():{};
    var settings=track.getSettings?track.getSettings():{};
    state.cameraCapabilities={track:track,caps:caps};
    state.torchOn=false;updateTorchControl();if(caps.torch)show("torchBtn");
    if(caps.zoom){
      var min=caps.zoom.min||1,max=caps.zoom.max||1,step=caps.zoom.step||0.1;
      var initial=settings.zoom||min;
      if(state.scanMode==="small")initial=Math.min(max,Math.max(min,min+(max-min)*0.65));
      $("zoomSlider").min=min;$("zoomSlider").max=max;$("zoomSlider").step=step;$("zoomSlider").value=initial;
      text("zoomValue",Number(initial).toFixed(1)+"×");show("zoomWrap");show("quickZoom");
      if(initial!==(settings.zoom||min))track.applyConstraints({advanced:[{zoom:initial}]}).catch(function(){});
    }
  }catch(e){console.warn("카메라 제어 미지원",e);}
}

function ensureScannerLibrary(){
  if(state.zxingReadyPromise)return state.zxingReadyPromise;
  state.zxingReadyPromise=(async function(){
    if(!window.ZXingWASM||typeof window.ZXingWASM.readBarcodes!=="function"){
      throw new Error("ZXing-C++ WASM JavaScript를 불러오지 못했습니다.");
    }
    /* 모듈은 한 번만 초기화하고 실제 WASM 인스턴스 생성 완료까지 기다린다. */
    if(typeof window.ZXingWASM.prepareZXingModule==="function"){
      await window.ZXingWASM.prepareZXingModule({fireImmediately:true});
    }
    if("BarcodeDetector" in window){
      try{
        state.detectorFormats=await BarcodeDetector.getSupportedFormats();
        state.nativeDetectors={};
        if(state.detectorFormats.length)state.nativeDetector=new BarcodeDetector({formats:state.detectorFormats});
      }catch(e){console.warn("BarcodeDetector 초기화 실패",e);}
    }
    return true;
  })().catch(function(err){state.zxingReadyPromise=null;throw err;});
  return state.zxingReadyPromise;
}

function stageLabel(s){return s==="rack"?"Rack":s==="shelf"?"Shelf":s==="unitBarcode"?"유니트바코드":"Slot";}
function setStage(s){
  state.stage=s;state.scanLocked=false;
  updateUI();
}
function restoreLocal(){
  try{state.records=JSON.parse(localStorage.getItem(RECORD_KEY)||"[]");if(!Array.isArray(state.records))state.records=[];}catch(e){state.records=[];}
  try{
    var c=JSON.parse(localStorage.getItem(CONFIG_KEY)||"{}");
    if(c.ring&&c.office){
      state.ring=c.ring;state.office=c.office;state.skipRack=!!c.skipRack;state.skipShelf=!!c.skipShelf;
      state.rack=c.rack||"";state.shelf=c.shelf||"";
      $("ringName").value=state.ring;$("officeName").value=state.office;
      $("skipRack").checked=state.skipRack;$("skipShelf").checked=state.skipShelf;
    }
  }catch(e){}
}

var previewFilterType="신규 증설";
// Keep the local calendar day, including dates stored by earlier Korean builds.
function workDate(value){
  if(value==null||value==="")return "";
  const raw=String(value).trim();
  const parts=raw.match(/^(\d{4})\s*[-./년]\s*(\d{1,2})\s*[-./월]\s*(\d{1,2})(?!\d)/);
  const pad=n=>String(n).padStart(2,"0");
  if(parts)return parts[1]+"-"+pad(parts[2])+"-"+pad(parts[3]);
  const date=value instanceof Date?value:new Date(raw);
  if(Number.isNaN(date.getTime()))return raw;
  return date.getFullYear()+"-"+pad(date.getMonth()+1)+"-"+pad(date.getDate());
}
function previewValue(value){
  var v=clean(value||"");
  return v?esc(v):'<span class="empty">미입력</span>';
}
function previewField(label,value){
  var v=clean(value||"");
  return '<dt>'+esc(label)+'</dt><dd'+(v?'':' class="empty"')+'>'+ (v?esc(v):'미입력') +'</dd>';
}
function buildPreviewCard(r,index){
  var type=r.workType||"신규 증설";
  var top='<div class="preview-record-top"><strong>No. '+(index+1)+' · '+esc(type)+'</strong><time>'+previewValue(workDate(r.createdAt))+'</time></div>';
  if(type==="재배치"){
    return '<article class="preview-record-card">'+top+
      '<dl class="preview-fields">'+previewField("장비 카테고리",r.unitCategory)+previewField("유니트명",r.unitName)+previewField("유니트 바코드",r.unitBarcode)+previewField("비고",r.memo)+'</dl>'+
      '<div class="preview-grid"><b>항목</b><b>재배치 전</b><b>재배치 후</b>'+
      ["Ring","Office","Slot","Wavelength"].map((key,i)=>"<strong>"+["링명","국사명","슬롯","파장"][i]+"</strong><span>"+previewValue(r["before"+key])+"</span><span>"+previewValue(r["after"+key])+"</span>").join("")+
      '</div></article>';
  }
  return '<article class="preview-record-card">'+top+'<dl class="preview-fields">'+
    previewField("국사명",r.office)+previewField("링명",r.ring)+previewField("Rack 바코드",r.rack)+previewField("Shelf 바코드",r.shelf)+previewField("Slot 바코드",r.slot)+previewField("Slot Number",r.slotNumber)+previewField("파장",r.wavelength)+previewField("장비 카테고리",r.unitCategory)+previewField("유니트명",r.unitName)+previewField("비고",r.memo)+'</dl></article>';
}
function openRecordsPreview(filterType){
  previewFilterType=filterType;
  var rows=state.records.filter(function(r){return (r.workType||"신규 증설")===filterType;});
  text("recordsPreviewTitle",filterType+" 저장 데이터 미리보기");
  text("recordsPreviewSummary","총 "+rows.length+"건 · 실물 바코드와 비교한 뒤 XLSX 저장 또는 공유하세요.");
  $("recordsPreviewList").innerHTML=rows.length?rows.map(buildPreviewCard).join(""):'<div class="preview-empty">미리보기할 저장 데이터가 없습니다.</div>';
  $("previewCsvBtn").disabled=!rows.length;$("previewShareBtn").disabled=!rows.length;
  show("recordsPreviewModal");document.documentElement.classList.add("preview-open");document.body.classList.add("preview-open");
  $("recordsPreviewList").scrollTop=0;
}
function closeRecordsPreview(){hide("recordsPreviewModal");document.documentElement.classList.remove("preview-open");document.body.classList.remove("preview-open");}

function onScan(decodedText,decodedResult){
  var value=normalizeDecodedValue(decodedText);if(!value||state.scanLocked)return;
  var fmt=(decodedResult&&decodedResult.format)||"Barcode/QR";
  var result={text:value,format:fmt,engine:decodedResult&&decodedResult.engine};
  if(!registerCandidate(result))return;
  state.scanLocked=true;vibrate();setScannerStatus(value+" · 반복 확인 완료","success");
  stopScanner(true).then(function(){applyCode(value,fmt,false);setTimeout(function(){state.scanLocked=false;},400);});
}

// Find clusters of parallel edges and small matrix codes in the original pixel grid.
function locate(p,w,h){
 const l=w+1,A=new Int32Array(l*(h+1)), B=new Int32Array(A.length);
 for(let y=1;y<h;y++){
  let a=0,b=0;
  for(let x=1,i=y*w+1,j=(y+1)*l+2;x<w;x++,i++,j++){
   a+=Math.min(135,Math.abs(p[i]-p[i-1]));
   b+=Math.min(135,Math.abs(p[i]-p[i-w]));
   A[j]=a+A[j-l]; B[j]=b+B[j-l];
  }
 }
 function box(M,i,x,y){return (M[i]-M[i-x]-M[i-y*l]+M[i-y*l-x])/(x*y)}
 let bar={score:0}, qr={score:0};
 for(let y=22;y<=h;y+=3)for(let x=22;x<=w;x+=3){
  let i=y*l+x;
  const weight=1-0.85*(((x-11)/w-.5)**2+((y-11)/h-.5)**2);
  let a=box(A,i,22,22),b=box(B,i,22,22);
  let s=(Math.min(a,b)*.75+Math.max(a,b)*.25)*weight;
  if(s>qr.score)qr={x:x-11,y:y-11,score:s};
  for(let dir=0;dir<2;dir++){
   let dx=dir?9:42,dy=dir?42:9;
   if(x<dx||y<dy)continue;
   s=(box(dir?B:A,i,dx,dy)-box(dir?A:B,i,dx,dy)*1.3)*weight;
   if(s>bar.score)bar={x:x-dx/2,y:y-dy/2,dir,score:s};
  }
 }
 return {bar,qr};
}
async function readFocused(im,live=false){
 const W=im.videoWidth||im.width,H=im.videoHeight||im.height,c=document.createElement("canvas"),ctx=c.getContext("2d",{willReadFrequently:true});
 const ratio=Math.max(W,H)/640,w=c.width=Math.round(W/ratio),h=c.height=Math.round(H/ratio);
 ctx.imageSmoothingQuality="high";ctx.drawImage(im,0,0,w,h);
 const raw=ctx.getImageData(0,0,w,h).data,p=new Uint8Array(w*h);
 for(let j=0;j<p.length;j++)p[j]=raw[j*4+1];
 // Average several source pixels per cell to prevent aliasing on WebKit.
 if(!live&&ratio>=3){
  c.width=w*3;c.height=h*3;ctx.drawImage(im,0,0,c.width,c.height);
  const d=ctx.getImageData(0,0,c.width,c.height).data;
  for(let y=0;y<h;y++)for(let x=0;x<w;x++){
   let sum=0;
   for(let t=0;t<3;t++){
    const k=1+12*((3*y+t)*w+x);
    sum+=d[k]+d[k+4]+d[k+8];
   }
   p[y*w+x]=Math.round(sum/9);
  }
 }
 const {bar,qr}=locate(p,w,h);
 const allowed=activeFormats(),preferQR=qr.score>bar.score*1.3;
 for(const square of [preferQR,!preferQR]){
  const formats=allowed.filter(f=>(square?["QRCode","DataMatrix","MicroQRCode"]:["Code128","Code93"]).includes(f));
  if(!formats.length)continue;
  const {x,y,dir,score}=square?qr:bar;
  if(!score)continue;
  const initial=Math.max(2,Math.min(7,ratio));
  // Try native resolution, then compensate for glare, tilt and weak contrast.
  const passes=square?[[initial,0,0],[3,0,60],[3,0,0],[4,0,1]]:
    [[initial,0,0],[3,0,210],[4,-.25,0],[4,.25,0],[3,0,1],[3,0,0]];
  for(const [scale,angle,threshold] of (live?passes.slice(0,2):passes)){
   const span=square?104:540,height=square?104:84;
   c.width=Math.round(span*scale);c.height=Math.round(height*scale);
   ctx.translate(c.width/2,c.height/2);if(dir)ctx.rotate(-Math.PI/2);
   ctx.rotate(angle);ctx.imageSmoothingQuality="high";ctx.drawImage(im,-x*scale,-y*scale,W*scale/ratio,H*scale/ratio);
   const img=ctx.getImageData(0,0,c.width,c.height);
   if(threshold===1)enhance(img);
   else if(threshold)for(let i=0,d=img.data;i<d.length;i+=4)d[i]=d[i+1]=d[i+2]=d[i+1]>threshold?255:0;
   const rs=await ZXingWASM.readBarcodes(img,{formats,tryHarder:true,tryRotate:true,tryInvert:false,tryDownscale:false,minLineCount:1,textMode:"Plain",maxNumberOfSymbols:1});
   const r=rs.find(a=>a.text&&!a.error&&a.isValid!==false);
   if(r)return r;
  }
  if(square&&!live&&preferQR&&formats.includes("QRCode")){
   const r=await rectifyQR(im,{x:x&~1,y:y&~1},ratio);
   if(r)return r;
  }
  if(live)break;
 }
}
function enhance(img){
 const {width:w,height:h,data:d}=img,L=w+1,A=new Int32Array(L*(h+1));
 for(let y=0;y<h;y++){
  let sum=0;
  for(let x=0,i=y*w,j=(y+1)*L+1;x<w;x++,i++,j++){
   sum+=d[4*i+1];A[j]=A[j-L]+sum;
  }
 }
 for(let y=0;y<h;y++){
  let t=Math.max(0,y-18)*L,b=Math.min(h,y+19)*L;
  for(let x=0,i=y*w*4;x<w;x++,i+=4){
   const l=Math.max(0,x-18),r=Math.min(w,x+19),mean=(A[b+r]-A[b+l]-A[t+r]+A[t+l])*L/((b-t)*(r-l));
   d[i]=d[i+1]=d[i+2]=128+5*(d[i+1]-mean);
  }
 }
}
// Rectify very small version-1 QR codes. Use only fixed QR structures
// (finder patterns, separators and timing lines) to estimate the grid.
function grids(p,w,h,q){
 const find=[],samples=[],fits=[];
 for(let j=-3;j<=3;j++)for(let i=-3;i<=3;i++)
  find.push([i,j,Math.max(Math.abs(i),Math.abs(j))===2?1:-1]);
 function pixel(x,y){
  const xx=Math.floor(x),yy=Math.floor(y),r=x-xx,s=y-yy,i=xx+w*yy;
  return (p[i]*(1-r)+p[i+1]*r)*(1-s)+(p[i+w]*(1-r)+p[i+w+1]*r)*s;
 }
 let best=-1,fit;
 function score(a){
  const [x,y,dx,dy,sx,sy]=a;
  let sum=0;
  for(let i=0;i<samples.length;i++){
   const el=samples[i],u=el[0],v=el[1];sum+=el[2]*pixel(x+u*dx+v*sx,y+u*dy+v*sy);
  }
  return sum/samples.length;
 }
 // Locate three finder centres in a roughly axis-aligned symbol, any quarter turn.
 for(let rot=0;rot<4;rot++){
  samples.length=0;
  const ux=[1,0,-1,0][rot],uy=[0,1,0,-1][rot];
  for(const [cx,cy] of [[-7,-7],[7,-7],[-7,7]])for(const [i,j,f] of find)
   samples.push([cx+i,cy+j,f===1?1.05:-.55]);
  let local=0,seed;
  for(let m=5;m<=10;m+=.2){
   const delta=16;
   for(let x=q.x-delta;x<=q.x+delta;x+=2)for(let y=q.y-delta;y<=q.y+delta;y+=2){
    const a=[x,y,m*ux,m*uy,-m*uy,m*ux],s=score(a);
    if(s>local){local=s;seed=a}
   }
  }
  if(!seed)continue;
  for(let i=-2;i<=2;i++)samples.push([i,-4,i%2?1:-1],[-4,i,i%2?1:-1]);
  for(let i=0;i<8;i++)samples.push([-3,-10+i,0.45],[-10+i,-3,0.45],[3,-10+i,.45],[10-i,-3,.45],[-3,10-i,.45],[-10+i,3,.45]);
  let a=seed,s=score(a);
  for(let step of [1.5,.8,.35,.2,.12,.07,.035]){
   for(let n=0;n<4;n++){
    let changed=false;
    for(let k=0;k<6;k++)for(let sign of [-1,1]){
     let b=a.slice();b[k]+=sign*step/(k<2?1:7);let t=score(b);
     if(t>s){s=t;a=b;changed=true}
    }
    if(!changed)break;
   }
  }
  fits.push({a,s});if(s>best){best=s;fit=a}
 }
 if(!fit||best<15)return [];
 return {fits};
}
async function rectifyQR(im,q,ratio){
 const c=document.createElement('canvas'),ctx=c.getContext('2d',{willReadFrequently:true});
 const w=c.width=c.height=320;
 ctx.drawImage(im,160-q.x*ratio,160-q.y*ratio);
 const raw=ctx.getImageData(0,0,w,w).data,p=new Uint8Array(w*w);
 for(let j=0;j<p.length;j++)p[j]=raw[j*4+1];
 const g=grids(p,w,w,{x:160,y:160});
 if(!g.fits)return;
 c.width=c.height=116;
 for(const {a,s} of g.fits.sort((a,b)=>b.s-a.s)){
 if(s<52)continue;
 for(let mid of [135,115,155,95,175]){
 // Fit quadratic distortion by maximizing module contrast. ZXing verifies parity.
 let params=Array(12).fill(0),vals=[];
 function score(par){
 let v=0;
 for(let j=-10;j<=10;j++)for(let i=-10;i<=10;i++){
 const u=i/10,b=j/10;
 let x=a[0]+i*a[2]+j*a[4]+par[0]+u*par[1]+b*par[2]+par[3]*u*b+par[4]*u*u+par[5]*b*b,
 y=a[1]+i*a[3]+j*a[5]+par[6]+u*par[7]+b*par[8]+par[9]*u*b+par[10]*u*u+par[11]*b*b;
 let k=Math.round(x)+Math.round(y)*w;
 let val=(p[k]+p[k-1]+p[k+1]+p[k-w]+p[k+w])/5;
 vals[21*(j+10)+i+10]=val;
 v+=Math.min(100,Math.abs(val-mid));
 }
 return v;
 }
 let best=score(params);
 for(let step of [1.5,1,.5,.25]){
 for(let n=0;n<4;n++)for(let k=0;k<12;k++)for(let sign of [1,-1]){
 let t=params.slice();t[k]+=step*sign;
 let v=score(t);if(v>best){best=v;params=t}
 }
 score(params);
 for(let th=65;th<=195;th+=5){
 ctx.fillStyle='#fff';ctx.fillRect(0,0,116,116);ctx.fillStyle='#000';
 vals.forEach((v,j)=>{if(v<th)ctx.fillRect(16+j%21*4,16+Math.floor(j/21)*4,4,4)})
 const [r]=await ZXingWASM.readBarcodes(ctx.getImageData(0,0,116,116),{formats:['QRCode'],isPure:true,textMode:'Plain'});
 if(r&&r.text&&!r.error&&r.isValid!==false)return r;
 }
 }
 }
}
}

function scanPhotoFile(file){
  if(!file)return;
  var resetGeneration=scanSession;
  return ensureScannerLibrary().then(async function(){
    setScannerStatus("고해상도 사진을 ZXing-C++로 분석하고 있습니다.");
    if(typeof createImageBitmap==="function"){
      let bitmap;
      try{
        bitmap=await createImageBitmap(file);
        const focused=await readFocused(bitmap);
        if(focused)return focused;
      }catch(err){console.warn("Focused decode",err);}
      finally{if(bitmap&&bitmap.close)bitmap.close();}
    }
    var direct=await window.ZXingWASM.readBarcodes(file,{formats:activeFormats(),tryHarder:true,tryRotate:true,tryInvert:true,tryDenoise:true,tryDownscale:true,maxNumberOfSymbols:4,minLineCount:1,textMode:"Plain"});
    if(direct&&direct.length)return direct.find(function(x){return x.text&&!x.error;})||direct[0];
    var bmp=await createImageBitmap(file),max=3600,scale=Math.min(1,max/Math.max(bmp.width,bmp.height));
    var c=$("scanCanvas"),ctx=c.getContext("2d",{willReadFrequently:true});c.width=Math.floor(bmp.width*scale);c.height=Math.floor(bmp.height*scale);
    ctx.drawImage(bmp,0,0,c.width,c.height);
    var nativeResult=await decodeWithNative(c);if(nativeResult){bmp.close&&bmp.close();return nativeResult;}
    var img=ctx.getImageData(0,0,c.width,c.height),z=await decodeWithZXing(img);bmp.close&&bmp.close();return z;
  }).then(function(result){
    if(resetGeneration!==scanSession)return;
    if(!result||!result.text)throw new Error("not found");
    return stopScanner(true).then(function(){applyCode(result.text,result.format||"ZXing-C++ 사진",false);});
  }).catch(function(err){
    if(resetGeneration!==scanSession)return;
    console.error(err);setScannerStatus("사진에서 코드를 찾지 못했습니다.","error");toast("사진에서 코드를 인식하지 못했습니다.");
  })
  .finally(function(){$("photoScanInput").value="";});
}
function getRegionRects(video){
  var base=activeScanRect(video),regions=[base];
  function centered(name,wr,hr){
    var w=Math.max(80,Math.floor(base.w*wr)),h=Math.max(80,Math.floor(base.h*hr));
    regions.push({name:name,x:Math.floor(base.x+(base.w-w)/2),y:Math.floor(base.y+(base.h-h)/2),w:w,h:h});
  }
  if(state.scanMode==="barcode"){
    centered("1D-중앙",0.88,0.78);centered("1D-소형확대",0.62,0.68);
  }else if(state.scanMode==="qr"){
    centered("2D-중앙",0.78,0.78);centered("2D-소형확대",0.52,0.52);
  }else if(state.scanMode==="small"){
    centered("소형-중앙",0.72,0.72);centered("소형-강화",0.48,0.48);centered("소형-가로",0.78,0.42);
  }else{

    centered("자동-중앙",0.82,0.78);centered("자동-소형",0.54,0.58);centered("자동-가로",0.92,0.46);
  }
  return regions;
}
function renderRegion(video,rect,variant){
  var canvas=$("scanCanvas"),ctx=canvas.getContext("2d",{willReadFrequently:true});
  var maxW=state.scanMode==="small"?2200:1800,maxH=state.scanMode==="small"?1600:1350;
  var scale=Math.max(.55,Math.min(state.scanMode==="small"?4.8:3.2,Math.min(maxW/rect.w,maxH/rect.h)));
  var tw=Math.max(240,Math.round(rect.w*scale)),th=Math.max(160,Math.round(rect.h*scale));
  canvas.width=tw;canvas.height=th;ctx.imageSmoothingEnabled=variant===0;ctx.imageSmoothingQuality="high";
  ctx.drawImage(video,rect.x,rect.y,rect.w,rect.h,0,0,tw,th);
  if(variant===0)return {canvas:canvas,imageData:ctx.getImageData(0,0,tw,th),label:rect.name+"/원본"};
  var image=ctx.getImageData(0,0,tw,th),d=image.data;
  var hist=new Uint32Array(256),sum=0;
  for(var i=0;i<d.length;i+=4){var g=Math.round(d[i]*0.299+d[i+1]*0.587+d[i+2]*0.114);hist[g]++;sum+=g;d[i]=d[i+1]=d[i+2]=g;}
  var mean=sum/(d.length/4),threshold=mean;
  if(variant===2){
    var total=d.length/4,sumB=0,wB=0,maxV=0,t=0;for(i=0;i<256;i++)sumB+=i*hist[i];
    for(i=0;i<256;i++){wB+=hist[i];if(!wB)continue;var wF=total-wB;if(!wF)break;sumB-=i*hist[i];var mB=sumB/wB,mF=(sum-sumB)/wF,v=wB*wF*(mB-mF)*(mB-mF);if(v>maxV){maxV=v;t=i;}}threshold=t||mean;
  }
  for(i=0;i<d.length;i+=4){
    var v=d[i];
    if(variant===1)v=Math.max(0,Math.min(255,(v-mean)*1.9+128));
    else if(variant===2)v=v>threshold?255:0;
    else if(variant===3)v=255-v;
    d[i]=d[i+1]=d[i+2]=v;
  }
  ctx.putImageData(image,0,0);
  return {canvas:canvas,imageData:image,label:rect.name+"/"+(variant===1?"대비":variant===2?"이진화":"반전")};
}
async function decodeWithNative(source){
  if(!state.nativeDetector)return null;
  try{
    var formats=nativeFormatsForMode();
    var key=state.scanMode+"|"+formats.join(",");
    var detector=formats.length?(state.nativeDetectors[key]||(state.nativeDetectors[key]=new BarcodeDetector({formats:formats}))):state.nativeDetector;
    var found=await detector.detect(source);
    if(found&&found.length)return {text:found[0].rawValue,format:found[0].format||"BarcodeDetector",engine:"Native"};
  }catch(e){console.debug("native miss",e);}
  return null;
}
async function decodeWithZXing(imageData,precise){
  var options={
    formats:precise?preciseFormats():fastFormats(),
    tryHarder:!!precise,tryRotate:!!precise,tryInvert:!!precise,tryDenoise:!!precise,
    tryDownscale:true,downscaleFactor:precise?2:1.6,downscaleThreshold:precise?700:500,
    maxNumberOfSymbols:precise?4:1,minLineCount:1,returnErrors:false,textMode:"Plain",eanAddOnSymbol:"Read"
  };
  var results=await window.ZXingWASM.readBarcodes(imageData,options);
  if(!results||!results.length)return null;
  var r=results.find(function(x){return x&&x.text&&!x.error;})||results[0];
  return r&&r.text&&r.isValid!==false?{text:r.text,format:r.format||r.symbology||"ZXing",symbology:r.symbology,engine:"ZXing-C++",isValid:r.isValid!==false,orientation:r.orientation}:null;
}
function renderFastRegion(video){
  var cfg=profileConfig(),rect=activeScanRect(video),maxWidth=isAndroidDevice()?Math.max(1600,cfg.maxFastWidth):cfg.maxFastWidth;
  var scale=Math.max(.45,Math.min(state.scanMode==="small"?3.2:2.2,maxWidth/rect.w));
  var tw=Math.max(480,Math.floor(rect.w*scale)),th=Math.max(240,Math.floor(rect.h*scale));
  var canvas=$("scanCanvas"),ctx=canvas.getContext("2d",{willReadFrequently:true});canvas.width=tw;canvas.height=th;ctx.imageSmoothingEnabled=true;ctx.imageSmoothingQuality="high";ctx.drawImage(video,rect.x,rect.y,rect.w,rect.h,0,0,tw,th);
  return {canvas:canvas,imageData:ctx.getImageData(0,0,tw,th),label:"고속 중앙/원본"};
}
function renderAutoFastRegions(video){
  var cfg=profileConfig(),base=activeScanRect(video);
  function capture(key,rx,ry,rw,rh,minW,minH){
    var maxWidth=isAndroidDevice()?Math.max(1600,cfg.maxFastWidth):cfg.maxFastWidth;
    var scale=Math.max(.45,Math.min(2.8,maxWidth/rw)),tw=Math.max(minW,Math.floor(rw*scale)),th=Math.max(minH,Math.floor(rh*scale));
    var c=state.autoCanvases[key]||(state.autoCanvases[key]=document.createElement("canvas")),x=c.getContext("2d",{willReadFrequently:true});c.width=tw;c.height=th;
    x.imageSmoothingEnabled=true;x.imageSmoothingQuality="high";x.drawImage(video,rx,ry,rw,rh,0,0,tw,th);return {canvas:c,imageData:x.getImageData(0,0,tw,th)};
  }
  var bw=base.w,bh=state.scanMode==="auto"?Math.max(120,Math.floor(base.h*.52)):base.h,bx=base.x,by=Math.floor(base.y+(base.h-bh)/2);
  var qs=Math.floor(Math.min(base.w,base.h)),qx=Math.floor(base.x+(base.w-qs)/2),qy=Math.floor(base.y+(base.h-qs)/2);
  var full=capture("full",base.x,base.y,base.w,base.h,480,280);
  var barcode=capture("barcode",bx,by,bw,bh,640,240);
  var verticalCanvas=state.autoCanvases.barcodeVertical||(state.autoCanvases.barcodeVertical=document.createElement("canvas"));
  var verticalContext=verticalCanvas.getContext("2d",{willReadFrequently:true});
  verticalCanvas.width=full.canvas.height;verticalCanvas.height=full.canvas.width;
  verticalContext.setTransform(0,1,-1,0,verticalCanvas.width,0);
  verticalContext.drawImage(full.canvas,0,0);
  verticalContext.setTransform(1,0,0,1,0,0);
  var vertical={canvas:verticalCanvas,imageData:verticalContext.getImageData(0,0,verticalCanvas.width,verticalCanvas.height)};
  return {full:full,barcode:barcode,barcodeVertical:vertical,qr:capture("qr",qx,qy,qs,qs,420,420)};
}
function rotateFastFrame(frame,key){
  var canvas=state.autoCanvases[key]||(state.autoCanvases[key]=document.createElement("canvas")),ctx=canvas.getContext("2d",{willReadFrequently:true});
  canvas.width=frame.canvas.height;canvas.height=frame.canvas.width;
  ctx.setTransform(0,1,-1,0,canvas.width,0);ctx.drawImage(frame.canvas,0,0);ctx.setTransform(1,0,0,1,0,0);
  return {canvas:canvas,imageData:ctx.getImageData(0,0,canvas.width,canvas.height)};
}
function frameSignature(video){
  var now=performance.now();if(now-state.lastFrameSignatureAt<180)return null;state.lastFrameSignatureAt=now;
  var c=state.qualityCanvas||(state.qualityCanvas=document.createElement("canvas"));c.width=24;c.height=18;var x=c.getContext("2d",{willReadFrequently:true});x.drawImage(video,0,0,24,18);var d=x.getImageData(0,0,24,18).data,sum=0;
  for(var i=0;i<d.length;i+=16)sum+=(d[i]+d[i+1]+d[i+2]);return Math.round(sum/100);
}
function recordDecodeTime(ms){
  state.decodeTimes.push(ms);if(state.decodeTimes.length>20)state.decodeTimes.shift();
  var avg=state.decodeTimes.reduce(function(a,b){return a+b;},0)/state.decodeTimes.length;
  text("performanceStatus","프로필 "+({fast:"고속",balanced:"균형",accurate:"정밀"}[state.performanceProfile])+" · 평균 판독 "+Math.round(avg)+"ms");
}
async function decodeFrame(){
  if(!state.scanning||state.decodeBusy||state.scanLocked)return;
  var resetGeneration=scanSession;
  var video=$("scannerVideo");if(!video.videoWidth||video.readyState<2)return;analyzeFrameQuality(video);if(state.focusPending)return;
  var cfg=profileConfig(),now=performance.now();if(now-state.lastDecodeAt<cfg.interval)return;
  if(cfg.qualitySkip&&(state.quality.brightness<30||state.quality.sharpness<3))return;
  state.lastDecodeAt=now;state.decodeBusy=true;state.decodeAttempts++;var started=performance.now();
  try{
    setScannerStatus(stageLabel(state.stage)+" 인식 대기 · 고속 병렬 판독 · 시도 "+state.decodeAttempts,"ready");
    var fastResults;
    if(state.scanMode==="auto"){
      var autoFrames=renderAutoFastRegions(video);
      var oneDOptions={formats:["Code128","Code93","Code39","ITF","EAN13","EAN8","UPCA","UPCE"],tryHarder:true,tryRotate:false,tryInvert:false,tryDenoise:false,tryDownscale:true,downscaleFactor:1.35,downscaleThreshold:720,maxNumberOfSymbols:1,minLineCount:1,returnErrors:false,textMode:"Plain",eanAddOnSymbol:"Read"};
      function firstZXing(rs,engine){var r=rs&&rs.find(function(x){return x&&x.text&&!x.error&&x.isValid!==false;});return r?{text:r.text,format:r.format||r.symbology||"ZXing",engine:engine,isValid:r.isValid!==false,orientation:r.orientation}:null;}
      fastResults=await Promise.all([
        decodeWithNative(autoFrames.full.canvas),
        window.ZXingWASM.readBarcodes(autoFrames.barcode.imageData,oneDOptions).then(function(rs){return firstZXing(rs,"ZXing-1D-H");}),
        window.ZXingWASM.readBarcodes(autoFrames.barcodeVertical.imageData,oneDOptions).then(function(rs){return firstZXing(rs,"ZXing-1D-V");}),
        window.ZXingWASM.readBarcodes(autoFrames.qr.imageData,{formats:["QRCode","DataMatrix","MicroQRCode","RMQRCode"],tryHarder:true,tryRotate:true,tryInvert:true,tryDenoise:true,tryDownscale:true,downscaleFactor:1.35,downscaleThreshold:720,maxNumberOfSymbols:1,minLineCount:1,returnErrors:false,textMode:"Plain"}).then(function(rs){return firstZXing(rs,"ZXing-2D");})
      ]);
    }else{
      var fastFrame=renderFastRegion(video);
      if(state.scanMode==="barcode"){
        var rotatedFastFrame=rotateFastFrame(fastFrame,"barcodeModeVertical");
        fastResults=await Promise.all([decodeWithNative(fastFrame.canvas),decodeWithZXing(fastFrame.imageData,false),decodeWithZXing(rotatedFastFrame.imageData,false)]);
      }else fastResults=await Promise.all([decodeWithNative(fastFrame.canvas),decodeWithZXing(fastFrame.imageData,false)]);
    }
    if(resetGeneration!==scanSession)return;
    if(!fastResults.some(Boolean)&&state.decodeAttempts%3===0){
      const focused=await readFocused(video,true);
      if(resetGeneration!==scanSession)return;
      if(focused)fastResults.push({...focused,engine:"ZXing-Focused"});
    }
    var fastHits=0;
    for(var fr=0;fr<fastResults.length&&!state.scanLocked;fr++){
      var fastResult=fastResults[fr];if(!fastResult)continue;fastHits++;
      if(fastResult.engine==="Native")state.nativeHit={value:normalizeDecodedValue(fastResult.text),at:Date.now()};else state.zxingHit={value:normalizeDecodedValue(fastResult.text),at:Date.now()};
      onScan(fastResult.text,fastResult);
    }
    if(fastHits){
      state.fastMissSince=performance.now();
    }else if(now-state.fastMissSince>=cfg.preciseAfter&&state.decodeAttempts%cfg.preciseEvery===0){
      var regions=getRegionRects(video),rect1=regions[state.regionIndex++%regions.length],rect2=regions[state.regionIndex++%regions.length],variant=state.variantIndex++%4;
      var f1=renderRegion(video,rect1,variant),copy=state.preciseCopyCanvas||(state.preciseCopyCanvas=document.createElement("canvas")),cx=copy.getContext("2d",{willReadFrequently:true});copy.width=f1.canvas.width;copy.height=f1.canvas.height;cx.drawImage(f1.canvas,0,0);var img1=cx.getImageData(0,0,copy.width,copy.height);
      var f2=renderRegion(video,rect2,(variant+1)%4);
      setScannerStatus(stageLabel(state.stage)+" 정밀 보강 탐색 · 2영역 병렬 · 시도 "+state.decodeAttempts,"ready");
      var results=await Promise.all([decodeWithZXing(img1,true),decodeWithZXing(f2.imageData,true)]);
      if(resetGeneration!==scanSession)return;
      for(var i=0;i<results.length&&!state.scanLocked;i++){var result=results[i];if(result){state.zxingHit={value:normalizeDecodedValue(result.text),at:Date.now()};onScan(result.text,result);}}
    }
  }catch(e){if(resetGeneration===scanSession){state.decodeErrors++;state.lastDecodeError=e&&e.message||String(e);if(state.decodeErrors<4||state.decodeErrors%20===0)console.warn("decode error",e);}}
  finally{if(resetGeneration===scanSession){recordDecodeTime(performance.now()-started);state.decodeBusy=false;}}
}

function scanningLoop(){if(!state.scanning)return;decodeFrame();state.animationId=requestAnimationFrame(scanningLoop);}

function chooseRearCamera(devices){
  var videos=devices.filter(function(d){return d.kind==="videoinput";});
  var rear=videos.find(function(d){
    var label=d.label||"";
    return /back|rear|environment|후면|후방/i.test(label)&&!/ultra|macro|tele|depth|wide angle|초광각|망원|접사/i.test(label);
  });
  if(!rear)rear=videos.find(function(d){return /back|rear|environment|후면|후방/i.test(d.label||"");});
  return rear||videos[videos.length-1]||null;
}
function cameraLabelScore(label){
  var value=String(label||"");
  var score=0;
  if(/back|rear|environment|후면|후방/i.test(value))score+=80;
  if(/front|user|전면|셀피/i.test(value))score-=1000;
  if(/main|primary|기본|주 카메라/i.test(value))score+=45;
  if(/ultra|macro|tele|depth|wide angle|초광각|망원|접사|심도/i.test(value))score-=80;
  return score;
}
function waitMs(ms){return new Promise(function(resolve){setTimeout(resolve,ms);});}
async function measureCameraPreview(stream){
  var video=null;
  try{
    video=document.createElement("video");
    video.muted=true;video.playsInline=true;video.autoplay=true;video.srcObject=stream;
    await video.play();
    var started=Date.now();
    while((!video.videoWidth||video.readyState<2)&&Date.now()-started<900)await waitMs(60);
    if(!video.videoWidth)return {sharpness:0,brightness:0};
    await waitMs(380);
    var canvas=document.createElement("canvas"),w=180,h=120;canvas.width=w;canvas.height=h;
    var ctx=canvas.getContext("2d",{willReadFrequently:true}),scores=[],brightnessValues=[];
    for(var sample=0;sample<3;sample++){
      var sourceWidth=video.videoWidth*.62,sourceHeight=video.videoHeight*.62;
      var sourceX=(video.videoWidth-sourceWidth)/2,sourceY=(video.videoHeight-sourceHeight)/2;
      ctx.drawImage(video,sourceX,sourceY,sourceWidth,sourceHeight,0,0,w,h);
      var data=ctx.getImageData(0,0,w,h).data,sum=0,edge=0,count=w*h;
      for(var i=0;i<data.length;i+=4)sum+=data[i]+data[i+1]+data[i+2];
      for(var y=1;y<h;y++)for(var x=1;x<w;x++){
        var a=(y*w+x)*4,left=(y*w+x-1)*4,up=((y-1)*w+x)*4;
        var gray=(data[a]+data[a+1]+data[a+2])/3;
        edge+=Math.abs(gray-(data[left]+data[left+1]+data[left+2])/3)+Math.abs(gray-(data[up]+data[up+1]+data[up+2])/3);
      }
      scores.push(edge/(count*2));brightnessValues.push(sum/(count*3));
      await waitMs(110);
    }
    scores.sort(function(a,b){return a-b;});brightnessValues.sort(function(a,b){return a-b;});
    return {sharpness:scores[1]||0,brightness:brightnessValues[1]||0};
  }catch(e){
    console.warn("camera preview measurement failed",e);
    return {sharpness:0,brightness:0};
  }finally{
    if(video){video.pause();video.srcObject=null;}
  }
}
async function inspectRearCamera(device){
  var stream=null;
  try{
    stream=await navigator.mediaDevices.getUserMedia({
      audio:false,
      video:{deviceId:{exact:device.deviceId},width:{ideal:1280},height:{ideal:720},frameRate:{ideal:30}}
    });
    var track=stream.getVideoTracks()[0];
    if(!track)return null;
    var caps=track.getCapabilities?track.getCapabilities():{};
    var settings=track.getSettings?track.getSettings():{};
    var modes=Array.isArray(caps.focusMode)?caps.focusMode:[];
    var supported=navigator.mediaDevices.getSupportedConstraints?navigator.mediaDevices.getSupportedConstraints():{};
    if(supported.pointsOfInterest){
      try{await track.applyConstraints({advanced:[{pointsOfInterest:[{x:.5,y:.5}]}]});}catch(e){}
    }
    if(modes.indexOf("continuous")>=0){
      try{await track.applyConstraints({advanced:[{focusMode:"continuous"}]});}catch(e){}
    }else if(modes.indexOf("single-shot")>=0){
      try{await track.applyConstraints({advanced:[{focusMode:"single-shot"}]});}catch(e){}
    }
    var measured=await measureCameraPreview(stream);
    var score=cameraLabelScore(device.label);
    if(settings.facingMode==="environment")score+=120;
    if(settings.facingMode==="user")score-=1000;
    if(modes.indexOf("continuous")>=0)score+=260;
    if(modes.indexOf("single-shot")>=0)score+=100;
    if(caps.focusDistance&&Number(caps.focusDistance.max)>Number(caps.focusDistance.min))score+=70;
    if(caps.torch===true||Array.isArray(caps.torch)&&caps.torch.indexOf(true)>=0)score+=35;
    if(caps.zoom&&Number(caps.zoom.max)>1)score+=Math.min(35,Math.round(Number(caps.zoom.max)*3));
    if(measured.brightness>=25&&measured.brightness<=235)score+=Math.min(300,Math.round(measured.sharpness*18));
    return {device:device,score:score,focusModes:modes,sharpness:measured.sharpness,brightness:measured.brightness};
  }catch(e){
    console.warn("camera probe failed",device.label||device.deviceId,e);
    return null;
  }finally{
    if(stream)stream.getTracks().forEach(function(track){track.stop();});
  }
}
async function selectBestRearCamera(devices){
  var videos=devices.filter(function(d){return d.kind==="videoinput";});
  if(!isAndroidDevice()||videos.length<2)return null;
  var cached=videos.find(function(d){return d.deviceId===state.autoSelectedCameraId;});
  if(cached)return cached;
  var candidates=videos.filter(function(d){return !/front|user|전면|셀피/i.test(d.label||"");});
  if(!candidates.length)candidates=videos;
  setScannerStatus("자동초점이 지원되는 기본 후면 카메라를 찾고 있습니다.");
  var best=null;
  for(var i=0;i<candidates.length;i++){
    setScannerStatus("기본 후면 카메라 자동 점검 중 · "+(i+1)+"/"+candidates.length);
    var result=await inspectRearCamera(candidates[i]);
    if(result&&(!best||result.score>best.score))best=result;
    await waitMs(90);
  }
  if(best&&best.score>-500){
    state.autoSelectedCameraId=best.device.deviceId;
    console.info("auto rear camera selected",best.device.label||best.device.deviceId,best.focusModes,best.score,best.sharpness);
    return best.device;
  }
  return chooseRearCamera(devices);
}
function populateCameraSelect(devices,selectedId){
  state.videoDevices=devices.filter(function(d){return d.kind==="videoinput";});var sel=$("cameraSelect");sel.innerHTML="";
  var auto=document.createElement("option");auto.value="";auto.textContent="후면 카메라 자동 선택";sel.appendChild(auto);
  state.videoDevices.forEach(function(d,i){var o=document.createElement("option");o.value=d.deviceId;o.textContent=d.label||("카메라 "+(i+1));sel.appendChild(o);});
  sel.value=selectedId||"";
}
function focusPointFromPointer(event){
  var video=$("scannerVideo"),wrap=$("readerWrap");
  if(!video||!wrap||!video.videoWidth||!video.videoHeight)return null;
  var rect=wrap.getBoundingClientRect(),scale=Math.max(rect.width/video.videoWidth,rect.height/video.videoHeight);
  var renderedWidth=video.videoWidth*scale,renderedHeight=video.videoHeight*scale;
  var cropX=(renderedWidth-rect.width)/2,cropY=(renderedHeight-rect.height)/2;
  return {
    x:Math.max(0,Math.min(1,((event.clientX-rect.left)+cropX)/renderedWidth)),
    y:Math.max(0,Math.min(1,((event.clientY-rect.top)+cropY)/renderedHeight)),
    left:Math.max(0,Math.min(rect.width,event.clientX-rect.left)),
    top:Math.max(0,Math.min(rect.height,event.clientY-rect.top))
  };
}
function showFocusPoint(point){
  var marker=$("tapFocusMarker");if(!marker||!point)return;
  marker.style.left=point.left+"px";marker.style.top=point.top+"px";
  marker.classList.remove("focus-visible");void marker.offsetWidth;marker.classList.add("focus-visible");
  clearTimeout(showFocusPoint.t);showFocusPoint.t=setTimeout(function(){marker.classList.remove("focus-visible");},900);
}
async function requestFocus(point){
  var info=state.cameraCapabilities;if(!info||!info.track)return false;var caps=info.caps||{};
  try{
    var modes=Array.isArray(caps.focusMode)?caps.focusMode:[];
    var supported=navigator.mediaDevices&&navigator.mediaDevices.getSupportedConstraints?navigator.mediaDevices.getSupportedConstraints():{};
    var pointApplied=false;
    if(supported.pointsOfInterest){
      try{await info.track.applyConstraints({advanced:[{pointsOfInterest:[{x:point&&Number.isFinite(point.x)?point.x:.5,y:point&&Number.isFinite(point.y)?point.y:.5}]}]});pointApplied=true;}catch(e){}
    }
    var canTryFocus=modes.length||supported.focusMode||pointApplied;
    if(!canTryFocus)return false;
    if(modes.indexOf("single-shot")>=0){
      await info.track.applyConstraints({advanced:[{focusMode:"single-shot"}]});
      if(modes.indexOf("continuous")>=0)setTimeout(function(){
        if(info.track.readyState==="live")info.track.applyConstraints({advanced:[{focusMode:"continuous"}]}).catch(function(){});
      },450);
    }else if(modes.indexOf("continuous")>=0||supported.focusMode){
      await info.track.applyConstraints({advanced:[{focusMode:"continuous"}]});
    }
    state.focusPending=true;text("qualityStatus","초점을 빠르게 맞추는 중입니다. 잠시 고정하세요.");$("qualityStatus").className="quality-status warn";
    setTimeout(function(){state.focusPending=false;},650);return true;
  }catch(e){console.warn("focus unsupported",e);return false;}
}
function clearAutoFocusMonitor(){
  if(state.autoFocusTimer)clearInterval(state.autoFocusTimer);
  state.autoFocusTimer=0;state.autoFocusSupported=false;state.focusPending=false;state.androidBlurCount=0;state.androidFocusKickCount=0;state.lastAndroidFocusKick=0;
}
async function maintainContinuousFocus(force){
  if(!state.autoFocusEnabled)return false;
  var info=state.cameraCapabilities;if(!info||!info.track||info.track.readyState==="ended")return false;
  var caps=info.caps||{},settings=info.track.getSettings?info.track.getSettings():{},focusModes=Array.isArray(caps.focusMode)?caps.focusMode:[];
  var supported=navigator.mediaDevices&&navigator.mediaDevices.getSupportedConstraints?navigator.mediaDevices.getSupportedConstraints():{};
  state.autoFocusSupported=focusModes.indexOf("continuous")>=0||(!focusModes.length&&!!supported.focusMode);
  async function applyOne(name,value){
    try{var item={};item[name]=value;await info.track.applyConstraints({advanced:[item]});return true;}
    catch(e){console.warn(name+" camera control unsupported",e);return false;}
  }
  if(state.autoFocusSupported&&(force||settings.focusMode!=="continuous")){
    state.autoFocusSupported=await applyOne("focusMode","continuous");
  }
  if(Array.isArray(caps.exposureMode)&&caps.exposureMode.indexOf("continuous")>=0&&(force||settings.exposureMode!=="continuous"))await applyOne("exposureMode","continuous");
  if(Array.isArray(caps.whiteBalanceMode)&&caps.whiteBalanceMode.indexOf("continuous")>=0&&(force||settings.whiteBalanceMode!=="continuous"))await applyOne("whiteBalanceMode","continuous");
  return state.autoFocusSupported;
}
async function disableAutomaticFocus(){
  clearAutoFocusMonitor();
  var info=state.cameraCapabilities;if(!info||!info.track||info.track.readyState==="ended")return false;
  var modes=Array.isArray((info.caps||{}).focusMode)?info.caps.focusMode:[];
  var mode=modes.indexOf("manual")>=0?"manual":modes.indexOf("fixed")>=0?"fixed":"";
  if(!mode)return false;
  try{await info.track.applyConstraints({advanced:[{focusMode:mode}]});return true;}catch(e){console.warn("focus off unsupported",e);return false;}
}
function isAndroidDevice(){return /Android/i.test(navigator.userAgent||"");}
async function startAutoFocusMonitor(){
  clearAutoFocusMonitor();
  if(!state.autoFocusEnabled){updateFocusControl(false,false);return false;}
  var supported=await maintainContinuousFocus(true);
  updateFocusControl(supported,false);
  text("qualityStatus",supported?"연속 자동초점 활성 · 코드를 중앙에 맞춰 주세요.":"기기 기본 자동초점 활성 · 코드를 중앙에 맞춰 주세요.");
  $("qualityStatus").className="quality-status good";
  if(isAndroidDevice()){
    setTimeout(function(){if(state.scanning&&state.autoFocusEnabled)requestFocus();},450);
    setTimeout(function(){if(state.scanning&&state.autoFocusEnabled)maintainContinuousFocus(true);},1300);
  }
  state.autoFocusTimer=setInterval(function(){
    if(!state.scanning||!state.autoFocusEnabled)return;
    maintainContinuousFocus(false);
    if(isAndroidDevice()){
      var quality=state.quality||{},usableLight=quality.brightness>=35&&quality.brightness<=230;
      if(usableLight&&quality.sharpness>0&&quality.sharpness<7)state.androidBlurCount++;
      else state.androidBlurCount=0;
      var now=Date.now();
      if(state.androidBlurCount>=2&&state.androidFocusKickCount<6&&now-state.lastAndroidFocusKick>2200){
        state.androidBlurCount=0;state.androidFocusKickCount++;state.lastAndroidFocusKick=now;requestFocus();
      }
    }
  },1200);
}
async function startScanner(){
  if(state.scanning)return;
  var resetGeneration=scanSession;
  openScannerModal();updateModeUI();resetCandidates();setScannerStatus("ZXing-C++ WASM 엔진을 준비하고 있습니다.");
  try{
    await ensureScannerLibrary();if(!navigator.mediaDevices||!navigator.mediaDevices.getUserMedia)throw new Error("카메라 API 미지원");
    if(!state.videoDevices.length){var permission=await navigator.mediaDevices.getUserMedia({video:{facingMode:{ideal:"environment"}},audio:false});permission.getTracks().forEach(function(t){t.stop();});await waitMs(120);}
    var devices=await navigator.mediaDevices.enumerateDevices();
    if(resetGeneration!==scanSession)return;
    populateCameraSelect(devices,state.selectedCameraId);
    var chosen=state.selectedCameraId
      ?state.videoDevices.find(function(d){return d.deviceId===state.selectedCameraId;})
      :await selectBestRearCamera(devices);
    var videoConstraints=chosen
      ?{deviceId:{exact:chosen.deviceId},width:{ideal:1920},height:{ideal:1080},frameRate:{ideal:30}}
      :{facingMode:{ideal:"environment"},width:{ideal:1920},height:{ideal:1080},frameRate:{ideal:30}};
    var constraints={audio:false,video:videoConstraints};
    var stream;
    if(resetGeneration!==scanSession)return;
    try{
      stream=await navigator.mediaDevices.getUserMedia(constraints);
    }catch(cameraError){
      if(resetGeneration!==scanSession)return;
      if(state.selectedCameraId||!chosen)throw cameraError;
      state.autoSelectedCameraId="";
      stream=await navigator.mediaDevices.getUserMedia({audio:false,video:{facingMode:{ideal:"environment"},width:{ideal:1920},height:{ideal:1080},frameRate:{ideal:30}}});
    }
    if(resetGeneration!==scanSession){stream.getTracks().forEach(function(t){t.stop();});return;}
    state.stream=stream;
    var video=$("scannerVideo");video.srcObject=state.stream;await video.play();
    if(resetGeneration!==scanSession)return;
    state.scanning=true;state.scanLocked=false;state.decodeBusy=false;state.frameIndex=0;state.decodeAttempts=0;state.decodeErrors=0;state.regionIndex=0;state.variantIndex=0;state.lastDecodeError="";state.scanStartedAt=performance.now();state.fastMissSince=state.scanStartedAt;state.decodeTimes=[];state.lastFrameSignature=null;state.nativeHit=null;state.zxingHit=null;
    setScannerStatus(stageLabel(state.stage)+" 인식 대기 · "+(state.autoFocusEnabled?"자동초점":"자동초점 OFF")+" · 다중 프레임 검증","ready");setupCameraControls();await startAutoFocusMonitor();scanningLoop();
  }catch(err){
    if(resetGeneration!==scanSession)return;
    console.error(err);state.scanning=false;setScannerStatus("카메라 또는 WASM 엔진을 실행하지 못했습니다: "+(err.message||err),"error");
  }
}
function stopScanner(closeModal){
  scanSession++;
  if(state.animationId)cancelAnimationFrame(state.animationId);
  clearAutoFocusMonitor();state.animationId=0;state.scanning=false;state.decodeBusy=false;state.scanLocked=false;resetCandidates();
  if(state.stream){state.stream.getTracks().forEach(function(t){t.stop();});state.stream=null;}
  var video=$("scannerVideo");if(video)video.srcObject=null;
  hide("torchBtn");hide("zoomWrap");
  if(closeModal!==false){state.autoFocusEnabled=true;closeScannerModal();}
  return Promise.resolve();
}

function download(name,content,type){
  var blob=new Blob([content],{type:type}),url=URL.createObjectURL(blob),a=document.createElement("a");
  a.href=url;a.download=name;document.body.appendChild(a);a.click();a.remove();
  setTimeout(function(){URL.revokeObjectURL(url);},1000);
}
function buildXlsxPackage(filterType){
  var exportRecords=state.records.filter(function(r){return !filterType||(r.workType||"신규 증설")===filterType;});
  if(!exportRecords.length){toast("선택한 작업유형에 내보낼 데이터가 없습니다.");return null;}
  if(!window.XLSX||!XLSX.utils||typeof XLSX.write!=="function"){toast("XLSX 저장 모듈을 불러오지 못했습니다. 인터넷 연결 후 다시 시도해 주세요.");return null;}
  var relocation=filterType==="재배치";
  var heads=relocation
    ?["인프라","설치국사","적용망","실장슬롯","파장","모듈","(인계지역→인수지역)","바코드","(인계지역→인수지역)","인프라","설치국사","적용망","실장슬롯","파장 (CH)","구축일시"]
    :["링명","설치국사","인프라","공사번호","국사바코드","TID","랙 바코드","셀프 바코드","실장슬롯","파장","실장 품목","부속바코드번호","구축일시","작업자","비고"];
  var rows=relocation
    ?[["재배치 전 사용 내역","","","","","","LG CNS 실적 자산인계 내역","","LG U+ 원 요청내역","재배치 후 사용 내역","","","","",""],heads]
    :[heads];
  exportRecords.forEach(function(r,i){
    rows.push(relocation
      ?[
        "",r.beforeOffice||"",r.beforeRing||"",r.beforeSlot||"",r.beforeWavelength||"",r.unitName||"",
        "",r.unitBarcode||"","",
        "",r.afterOffice||"",r.afterRing||"",r.afterSlot||"",r.afterWavelength||"",workDate(r.createdAt)
      ]
      :[
        r.ring||"",r.office||"",
        "","","","",
        r.rack||"",r.shelf||"",r.slotNumber||"",r.wavelength||"",r.unitName||"",r.slot||"",
        workDate(r.createdAt),"",r.memo||""
      ]);
  });
  var sheet=XLSX.utils.aoa_to_sheet(rows);
  sheet["!cols"]=(relocation
    ?[12,16,24,12,12,16,24,22,24,12,16,24,12,13,18]
    :[18,16,12,14,16,18,18,18,12,10,28,20,18,12,28]).map(function(width){return {wch:width};});
  sheet["!rows"]=relocation?[{hpt:24},{hpt:30}]:[{hpt:30}];
  if(relocation){
    sheet["!merges"]=[
      XLSX.utils.decode_range("A1:F1"),
      XLSX.utils.decode_range("G1:H1"),
      XLSX.utils.decode_range("J1:O1")
    ];
  }
  var headerRow=relocation?1:0;
  sheet["!autofilter"]={ref:XLSX.utils.encode_range({s:{r:headerRow,c:0},e:{r:rows.length-1,c:heads.length-1}})};
  var thin={style:"thin",color:{rgb:"404040"}};
  var baseStyle={
    font:{name:"맑은 고딕",sz:10},
    alignment:{horizontal:"center",vertical:"center",wrapText:true},
    border:{top:thin,bottom:thin,left:thin,right:thin}
  };
  var palette={
    grey:"D9E1F2",yellow:"FFFF00",
    blueHeader:"9DC3E6",blueBody:"DDEBF7",
    pinkHeader:"E6B8B7",pinkBody:"FCE4D6",white:"FFFFFF"
  };
  function styled(fill,bold){
    return {
      font:{name:"맑은 고딕",sz:10,bold:!!bold},
      alignment:baseStyle.alignment,
      border:baseStyle.border,
      fill:{patternType:"solid",fgColor:{rgb:fill}}
    };
  }
  for(var rowIndex=0;rowIndex<rows.length;rowIndex++){
    for(var columnIndex=0;columnIndex<heads.length;columnIndex++){
      var address=XLSX.utils.encode_cell({r:rowIndex,c:columnIndex});
      if(!sheet[address])sheet[address]={t:"s",v:""};
      if(!relocation){
        sheet[address].s=styled(columnIndex===11?palette.yellow:palette.grey,rowIndex===0);
        if(rowIndex>0&&columnIndex!==11)sheet[address].s=Object.assign({},baseStyle);
      }else{
        var isHeader=rowIndex<2;
        var fill=columnIndex<=5?(isHeader?palette.blueHeader:palette.blueBody)
          :columnIndex===7&&rowIndex>1?palette.yellow
          :columnIndex>=9?(isHeader?palette.pinkHeader:palette.pinkBody)
          :palette.white;
        sheet[address].s=styled(fill,isHeader);
      }
    }
  }
  var workbook=XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook,sheet,relocation?"재배치":"신규증설");
  var content=XLSX.write(workbook,{bookType:"xlsx",type:"array",compression:true,cellStyles:true});
  var fileType=filterType==="재배치"?"재배치":"신규증설";
  var now=new Date();
  var dateText=String(now.getFullYear())+String(now.getMonth()+1).padStart(2,"0")+String(now.getDate()).padStart(2,"0");
  var seqKey="assetBarcodeXlsxSeq:"+fileType+":"+dateText;
  var sequence=parseInt(localStorage.getItem(seqKey)||"0",10)+1;
  return {fileType:fileType,dateText:dateText,seqKey:seqKey,sequence:sequence,fileName:fileType+"_자산바코드_"+dateText+"-"+sequence+".xlsx",content:content};
}
function commitXlsxSequence(pkg){localStorage.setItem(pkg.seqKey,String(pkg.sequence));}
function exportXLSX(filterType){
  var pkg=buildXlsxPackage(filterType);if(!pkg)return;
  download(pkg.fileName,pkg.content,"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  commitXlsxSequence(pkg);
}
function shareValue(value){return clean(value)||"-";}
function buildShareText(filterType){
  var relocation=filterType==="재배치";
  var records=state.records.filter(function(r){return (r.workType||"신규 증설")===(relocation?"재배치":"신규 증설");});
  if(!records.length){toast("선택한 작업유형에 공유할 데이터가 없습니다.");return "";}
  var lines=["["+(relocation?"재배치":"신규 증설")+" 자산바코드]","총 "+records.length+"건"];
  records.forEach(function(r,i){
    lines.push("","No. "+(i+1));
    if(relocation){
      lines.push(
        "재배치 전 국사: "+shareValue(r.beforeOffice),
        "재배치 전 링명: "+shareValue(r.beforeRing),
        "재배치 전 슬롯: "+shareValue(r.beforeSlot),
        "재배치 전 파장: "+shareValue(r.beforeWavelength),
        "장비 카테고리: "+shareValue(r.unitCategory),
        "유니트명: "+shareValue(r.unitName),
        "유니트바코드: "+shareValue(r.unitBarcode),
        "재배치 후 국사: "+shareValue(r.afterOffice),
        "재배치 후 링명: "+shareValue(r.afterRing),
        "재배치 후 슬롯: "+shareValue(r.afterSlot),
        "재배치 후 파장: "+shareValue(r.afterWavelength),
        "비고: "+shareValue(r.memo),
        "구축일자: "+shareValue(workDate(r.createdAt))
      );
    }else{
      lines.push(
        "링명: "+shareValue(r.ring),
        "국사명: "+shareValue(r.office),
        "Rack: "+shareValue(r.rack),
        "Shelf: "+shareValue(r.shelf),
        "Slot 바코드: "+shareValue(r.slot),
        "Slot Number: "+shareValue(r.slotNumber),
        "파장: "+shareValue(r.wavelength),
        "장비 카테고리: "+shareValue(r.unitCategory),
        "유니트명: "+shareValue(r.unitName),
        "비고: "+shareValue(r.memo),
        "구축일자: "+shareValue(workDate(r.createdAt))
      );
    }
  });
  return lines.join("\n");
}
async function copyShareText(content){
  try{
    if(navigator.clipboard&&window.isSecureContext){await navigator.clipboard.writeText(content);return true;}
  }catch(e){console.warn("clipboard API unavailable",e);}
  try{
    var area=document.createElement("textarea");area.value=content;area.setAttribute("readonly","");area.style.position="fixed";area.style.opacity="0";
    document.body.appendChild(area);area.select();area.setSelectionRange(0,area.value.length);
    var copied=document.execCommand&&document.execCommand("copy");area.remove();return !!copied;
  }catch(err){console.warn("clipboard fallback unavailable",err);return false;}
}
function shareFingerprint(filterType){
  return filterType+"|"+state.records.filter(function(r){
    return (r.workType||"신규 증설")===filterType;
  }).map(function(r){return r.id||r.createdAt||"";}).join("|");
}
function prepareSharePayload(filterType){
  var fingerprint=shareFingerprint(filterType),cached=preparedShareCache[filterType];
  if(cached&&cached.fingerprint===fingerprint)return cached;
  var content=buildShareText(filterType);if(!content)return null;
  var title=(filterType==="재배치"?"재배치":"신규 증설")+" 자산바코드";
  var pkg=buildXlsxPackage(filterType);if(!pkg)return null;
  var types=[
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/octet-stream",
    "application/vnd.ms-excel"
  ];
  var files=[];
  types.forEach(function(type){
    try{files.push(new File([pkg.content],pkg.fileName,{type:type}));}catch(e){}
  });
  if(!files.length)return null;
  cached={fingerprint:fingerprint,content:content,title:title,pkg:pkg,files:files,attempt:0};
  preparedShareCache[filterType]=cached;return cached;
}
async function shareRecordText(filterType){
  var prepared=prepareSharePayload(filterType);if(!prepared)return;
  var content=prepared.content,title=prepared.title,pkg=prepared.pkg;
  var mime="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  async function fallbackToCopyAndDownload(){
    var copied=await copyShareText(content);
    if(pkg){download(pkg.fileName,pkg.content,mime);commitXlsxSequence(pkg);}
    delete preparedShareCache[filterType];
    toast(copied?"내용을 복사하고 XLSX를 저장했습니다. 카카오톡에 붙여넣어 주세요.":"XLSX를 저장했지만 이 브라우저에서는 내용 공유를 지원하지 않습니다.");
  }
  if(isAndroidDevice()||!navigator.share){
    await fallbackToCopyAndDownload();
    return;
  }
  var file=prepared.files[0];
  if(navigator.canShare){
    try{
      if(!navigator.canShare({files:[file]})){await fallbackToCopyAndDownload();return;}
    }catch(canShareError){
      console.warn("file share capability check failed",canShareError);
      await fallbackToCopyAndDownload();return;
    }
  }
  try{
    await navigator.share({title:title,text:content,files:[file]});
    commitXlsxSequence(pkg);delete preparedShareCache[filterType];
    toast("공유 화면에서 카카오톡을 선택하면 XLSX 파일과 저장 내용이 함께 전달됩니다.");
  }catch(err){
    if(err&&err.name==="AbortError")return;
    console.warn("combined share failed; using safe fallback",err);
    await fallbackToCopyAndDownload();
  }
}
function relocationImportFingerprint(record){return [record.beforeOffice,record.beforeRing,record.beforeSlot,record.beforeWavelength,record.unitName,record.unitBarcode,record.afterOffice,record.afterRing,record.afterSlot,record.afterWavelength,workDate(record.createdAt)].map(function(v){return clean(v||"");}).join("\u001f");}
function parseRelocationSheetRows(rows){
  var headerIndex=rows.findIndex(function(row){return clean(row[0])==="인프라"&&clean(row[1])==="설치국사"&&clean(row[5])==="모듈"&&clean(row[7])==="바코드";});
  if(headerIndex<0)throw new Error("unsupported relocation format");
  return rows.slice(headerIndex+1).map(function(row){
    var values=[row[1],row[2],row[3],row[4],row[5],row[7],row[10],row[11],row[12],row[13],row[14]].map(function(v){return clean(v==null?"":String(v));});
    if(!values.some(Boolean))return null;
    return {beforeOffice:values[0],beforeRing:values[1],beforeSlot:values[2],beforeWavelength:values[3],unitName:values[4],unitBarcode:values[5],afterOffice:values[6],afterRing:values[7],afterSlot:values[8],afterWavelength:values[9],createdAt:values[10]};
  }).filter(Boolean);
}
async function importRelocationXlsx(file){
  if(!file)return;
  if(file.size>10*1024*1024){toast("10MB 이하의 재배치 XLSX 파일을 선택하세요.");return;}
  if(!window.XLSX||!XLSX.utils||typeof XLSX.read!=="function"){toast("XLSX 불러오기 모듈을 사용할 수 없습니다. 인터넷 연결 후 다시 시도해 주세요.");return;}
  var resetGeneration=workResetGeneration;
  try{
    var buffer=await file.arrayBuffer();
    if(resetGeneration!==workResetGeneration)return;
    var workbook=XLSX.read(buffer,{type:"array",cellDates:false});
    var sheet=workbook.Sheets[workbook.SheetNames.indexOf("재배치")>=0?"재배치":workbook.SheetNames[0]];
    if(!sheet)throw new Error("worksheet missing");
    var rows=XLSX.utils.sheet_to_json(sheet,{header:1,defval:"",raw:false});
    var parsedRows=parseRelocationSheetRows(rows);
    var existing={};state.records.filter(function(r){return (r.workType||"신규 증설")==="재배치";}).forEach(function(r){const key=relocationImportFingerprint(r);existing[key]=(existing[key]||0)+1;});
    var imported=[];
    parsedRows.forEach(function(values){
      var now=workDate(new Date());
      var record={id:String(Date.now())+"-"+Math.random().toString(16).slice(2),workType:"재배치",beforeOffice:values.beforeOffice,beforeRing:values.beforeRing,beforeSlot:values.beforeSlot,beforeWavelength:values.beforeWavelength,unitCategory:"",unitName:values.unitName,unitBarcode:values.unitBarcode,afterOffice:values.afterOffice,afterRing:values.afterRing,afterSlot:values.afterSlot,afterWavelength:values.afterWavelength,memo:"",createdAt:workDate(values.createdAt)||now,updatedAt:"",ring:"",office:"",rack:"",shelf:"",slot:"",wavelength:"",slotNumber:""};
      var key=relocationImportFingerprint(record);if(existing[key]){existing[key]--;return;}imported.push(record);
    });
    if(!imported.length){toast("불러올 신규 재배치 데이터가 없습니다. 파일 양식 또는 중복 데이터를 확인하세요.");return;}
    if(!persist(state.records.concat(imported)))return;
    listing("relocation");
    if(imported.length===1)edit(imported[0]);
    else{toast(imported.length+"건을 불러왔습니다. 수정할 데이터의 불러오기 버튼을 선택하세요.");}
  }catch(err){
    if(resetGeneration!==workResetGeneration)return;
    console.error("relocation XLSX import failed",err);
    toast("재배치 XLSX를 불러오지 못했습니다. 이 앱에서 내보낸 재배치 파일인지 확인하세요.");
  }
}

$("photoScanInput").addEventListener("change",function(){
  if(this.files&&this.files[0])scanPhotoFile(this.files[0]);
});
$("stopScannerBtn").addEventListener("click",function(){stopScanner(true);});
$("closeScannerBtn").addEventListener("click",function(){stopScanner(true);});
document.querySelectorAll(".scan-mode").forEach(function(btn){
  btn.addEventListener("click",function(){
    var next=btn.dataset.mode;
    if(next===state.scanMode)return;
    state.scanMode=next;resetCandidates();
    updateModeUI();
    setScannerStatus("스캔 모드를 변경하고 카메라를 다시 시작합니다.");
    stopScanner(false).then(startScanner);
  });
});
$("performanceProfile").addEventListener("change",function(){state.performanceProfile=this.value;resetCandidates();state.scanStartedAt=performance.now();state.fastMissSince=state.scanStartedAt;state.decodeTimes=[];text("performanceStatus","프로필 변경 적용 중");});
$("cameraSelect").addEventListener("change",function(){
  state.selectedCameraId=this.value;
  if(!state.selectedCameraId)state.autoSelectedCameraId="";
  stopScanner(false).then(startScanner);
});
$("readerWrap").addEventListener("pointerup",async function(event){
  if(!state.scanning||!state.autoFocusEnabled||state.focusPending||event.isPrimary===false)return;
  var point=focusPointFromPointer(event);if(!point)return;
  showFocusPoint(point);
  var focused=await requestFocus(point);
  if(!focused)focused=await requestFocus();
  if(focused){
    setScannerStatus(stageLabel(state.stage)+" 터치 초점 적용 · 다중 프레임 검증","ready");
    setTimeout(function(){if(state.scanning)maintainContinuousFocus(true);},700);
  }else{
    await maintainContinuousFocus(true);
    text("qualityStatus","기기 기본 자동초점으로 중앙을 다시 맞춥니다.");$("qualityStatus").className="quality-status good";
  }
});
$("focusBtn").addEventListener("click",async function(){
  if(state.autoFocusEnabled){
    state.autoFocusEnabled=false;updateFocusControl(false,false);
    var disabled=await disableAutomaticFocus();
    text("qualityStatus",disabled?"자동 초점을 껐습니다.":"앱 자동초점 보정을 껐습니다.");$("qualityStatus").className="quality-status";
    setScannerStatus(stageLabel(state.stage)+" 인식 대기 · 자동초점 OFF · 다중 프레임 검증","ready");
    toast(disabled?"자동 초점을 껐습니다.":"앱의 자동초점 보정을 껐습니다.");
  }else{
    state.autoFocusEnabled=true;updateFocusControl(false,true);
    var focused=await requestFocus();if(focused)await waitMs(500);
    var continuous=await startAutoFocusMonitor();
    updateFocusControl(continuous||focused,false);
    setScannerStatus(stageLabel(state.stage)+" 인식 대기 · 자동초점 ON · 다중 프레임 검증","ready");
    toast(focused||continuous?"자동 초점을 켰습니다.":"기기 기본 자동초점을 사용합니다.");
  }
});
document.querySelectorAll("#quickZoom button").forEach(function(btn){btn.addEventListener("click",function(){
  if(!state.cameraCapabilities||!state.cameraCapabilities.track)return;var caps=state.cameraCapabilities.caps.zoom||{},v=Math.max(caps.min||1,Math.min(caps.max||1,Number(btn.dataset.zoom)));
  $("zoomSlider").value=v;text("zoomValue",v.toFixed(1)+"×");state.cameraCapabilities.track.applyConstraints({advanced:[{zoom:v}]}).catch(function(){});
});});
$("torchBtn").addEventListener("click",function(){
  if(!state.cameraCapabilities||!state.cameraCapabilities.track)return;
  state.torchOn=!state.torchOn;
  state.cameraCapabilities.track.applyConstraints({advanced:[{torch:state.torchOn}]}).then(function(){
    updateTorchControl();toast(state.torchOn?"카메라 조명을 켰습니다.":"카메라 조명을 껐습니다.");
  }).catch(function(){state.torchOn=false;updateTorchControl();toast("이 기기에서는 조명을 제어할 수 없습니다.");});
});
$("zoomSlider").addEventListener("input",function(){
  var value=Number(this.value);
  text("zoomValue",value.toFixed(1)+"×");
  if(state.cameraCapabilities&&state.cameraCapabilities.track){
    state.cameraCapabilities.track.applyConstraints({advanced:[{zoom:value}]}).catch(function(){});
  }
});
$("unitCategory").addEventListener("change",function(){populateUnitNames();});
$("manualUnitName").addEventListener("input",function(){this.value=this.value.replace(/[\u0000-\u001F\u007F]/g,"").slice(0,80);});
$("slotNumber").addEventListener("input",function(){
  this.value=this.value.toUpperCase().replace(/[^0-9A-F]/g,"").slice(0,3);
  if(this.value.length>1){
    this.value=this.value.charAt(0)+this.value.slice(1).replace(/\D/g,"");
  }
});
$("saveSlotBtn").addEventListener("click",saveSlot);
function environmentCheck(){
  var okSecure=location.protocol==="https:"||location.hostname==="localhost";
  var okCamera=!!(navigator.mediaDevices&&navigator.mediaDevices.getUserMedia);
  if(okSecure&&okCamera){text("envStatus","HTTPS 및 카메라 API 사용 가능");$("envStatus").className="status ok";}
  else if(!okSecure){text("envStatus","HTTPS가 아니므로 카메라가 차단될 수 있습니다.");$("envStatus").className="status bad";}
  else{text("envStatus","현재 브라우저에서 카메라 API를 사용할 수 없습니다.");$("envStatus").className="status bad";}
  
}
// Forms and navigation. Only commit an edit after comparing it with the saved row.
const types={new:"신규 증설",relocation:"재배치"};
const locationKeys=["beforeRing","beforeOffice","beforeSlot","beforeWavelength","afterRing","afterOffice","afterSlot","afterWavelength"];
const fields={ring:"링명",office:"국사명",rack:"Rack",shelf:"Shelf",unitBarcode:"유니트 바코드",slotNumber:"슬롯 번호",wavelength:"파장",unitCategory:"장비 카테고리",unitName:"유니트명",memo:"비고"};
locationKeys.forEach((k,i)=>fields[k]=(i<4?"재배치 전 ":"재배치 후 ")+["링명","국사명","슬롯","파장"][i%4]);
const value=id=>clean($(id).value);
const kind=r=>r.workType===types.relocation?"relocation":"new";
let scanSession=0,tab="all",original=null,pending=null,position=0,action="",draft=null;
const dirty=new Set();
function persist(records){
  try{localStorage.setItem(RECORD_KEY,JSON.stringify(records));}
  catch(e){toast("기기에 저장하지 못했습니다. 저장 공간을 확인하세요.");return false;}
  state.records=records;
  preparedShareCache={};
  text("count",records.length+"건");
  return true;
}
function updateUI(){
  const page=state.workMode||"home";
  for(const id of ["home","new","relocation","list"])$(id).hidden=id!==page;
  text("count",state.records.length+"건");
  for(const key of ["Rack","Shelf"]){
    const id=key.toLowerCase();
    $(id+"Code").disabled=document.querySelector('[data-scan="'+id+'"]').disabled=$("skip"+key).checked;
  }
  if(types[page]){
    const header=$(page).querySelector("h1");
    header.lastChild.textContent=" "+types[page]+(original?" 기록 수정":page==="new"?" · Slot 입력":" 정보 입력");
    text("saveSlotBtn",original?"변경사항 확인":"저장 후 다음 Slot");
    text("saveRelocationBtn",original?"변경사항 확인":"재배치 저장");
    $("scanUnitBarcodeBtn").lastChild.textContent=original?" 재스캔":" 스캔";
    $("resetCurrentBtn").hidden=$("resetRelocationBtn").hidden=!!original;
  }
  if(page==="list")renderRecords();
}
function go(mode){
  hide("toast");
  stopScanner(true);
  state.workMode=mode;
  document.body.dataset.mode=mode;
  updateUI();
  window.scrollTo(0,mode==="list"?position:0);
}
function listing(filter="all"){
  tab=filter;position=0;$("search").value="";$("tools").hidden=true;
  go("list");
}
function hasUnsavedWork(){return !!(dirty.size||original||state.scanning||!$("scannerModal").classList.contains("hidden"));}
function remember(){
  if(original)return;
  const config=basic();
  try{localStorage.setItem(CONFIG_KEY,JSON.stringify(config));}catch(e){toast("기본 정보를 저장할 수 없습니다.");}
}
function basic(){
  const skipRack=$("skipRack").checked,skipShelf=$("skipShelf").checked;
  return {ring:value("ringName"),office:value("officeName"),skipRack,skipShelf,
    rack:skipRack?"":value("rackCode"),shelf:skipShelf?"":value("shelfCode")};
}
function startScan(stage){
  state.stage=stage;
  startScanner();
}
function applyCode(code){
  const stage=state.stage;
  const input=$(stage==="unitBarcode"?stage:stage+"Code");
  input.value=clean(code);
  dirty.add(state.workMode);
  if(stage==="rack"||stage==="shelf")remember();
  input.scrollIntoView({block:"nearest"});
  toast(stageLabel(stage)+" 인식 완료");
}
function resetFields(mode){
  $(mode).querySelectorAll("input,textarea,select").forEach(el=>{
    if(el.type==="checkbox")el.checked=false;else el.value="";
  });
  if(mode==="new")populateUnitNames();else populateRelocationUnitNames();
  dirty.delete(mode);
}
function clearInputs(){
  original=pending=draft=null;
  resetFields("new");resetFields("relocation");
  try{localStorage.removeItem(CONFIG_KEY);}catch(e){}
}
function edit(r){
  original=r;position=window.scrollY;
  const mode=kind(r),rel=mode==="relocation";
  draft=Array.from($(mode).querySelectorAll("input,select,textarea"),el=>[el,el.value,el.checked]);
  draft.modified=dirty.has(mode);
  if(rel){
    locationKeys.forEach(k=>$(k).value=r[k]||"");
    $("unitBarcode").value=r.unitBarcode||"";$("relocationMemo").value=r.memo||"";
  }else{
    for(const key of ["Rack","Shelf"]){
      const code=r[key.toLowerCase()];
      $("skip"+key).checked=code==="생략";
      $(key.toLowerCase()+"Code").value=code==="생략"?"":code||"";
    }
    $("ringName").value=r.ring||"";$("officeName").value=r.office||"";
    $("slotCode").value=r.slot||r.unitBarcode||"";
    for(const k of ["slotNumber","wavelength","memo"])$(k).value=r[k]||"";
  }
  $(rel?"relocationUnitCategory":"unitCategory").value=r.unitCategory||"";
  (rel?populateRelocationUnitNames:populateUnitNames)(r.unitName);
  $(rel?"relocationManualUnitName":"manualUnitName").value=$(rel?"relocationUnitName":"unitName").value?"":r.unitName||"";
  go(mode);
}
function leaveEdit(){
  const mode=kind(original);
  for(const [el,v,checked] of draft){
    el.value=v;
    if(el.type==="checkbox")el.checked=checked;
    if(el.id==="unitCategory")populateUnitNames();
    if(el.id==="relocationUnitCategory")populateRelocationUnitNames();
  }
  if(!draft.modified)dirty.delete(mode);
  draft=original=pending=null;
  go("list");
}
function saveSlot(){
  const rel=state.workMode==="relocation";
  const cfg=basic(), now=workDate(new Date());
  const r={...original,id:original?original.id:Date.now()+"-"+Math.random().toString(16).slice(2),
    createdAt:workDate(original?.createdAt)||now,updatedAt:original?now:"",workType:types[state.workMode],
    unitCategory:value(rel?"relocationUnitCategory":"unitCategory"),
    unitName:value(rel?"relocationManualUnitName":"manualUnitName")||value(rel?"relocationUnitName":"unitName"),
    unitBarcode:value(rel?"unitBarcode":"slotCode"),memo:value(rel?"relocationMemo":"memo")};
  if(rel){
    locationKeys.forEach(k=>r[k]=value(k));
    for(const k of ["ring","office","rack","shelf","slot","slotNumber","wavelength"])r[k]="";
  }else{
    if(!cfg.ring||!cfg.office)return toast("링명과 국사명을 입력하세요.");
    if(!cfg.skipRack&&!cfg.rack||!cfg.skipShelf&&!cfg.shelf)return toast("Rack과 Shelf를 입력하거나 생략하세요.");
    if(!r.unitBarcode)return toast("Slot 바코드를 입력하세요.");
    if(!/^[0-9A-F][0-9]{2}$/.test(value("slotNumber")))return toast("슬롯 번호는 첫 글자 0~9 또는 A~F, 뒤 두 자리는 숫자입니다.");
    if(!r.unitName)return toast("유니트명을 선택하거나 직접 입력하세요.");
    Object.assign(r,{ring:cfg.ring,office:cfg.office,rack:cfg.skipRack?"생략":cfg.rack,shelf:cfg.skipShelf?"생략":cfg.shelf,
      slot:r.unitBarcode,slotNumber:value("slotNumber"),wavelength:value("wavelength")});
  }
  if(original){
    const diff=Object.keys(fields).filter(k=>(original[k]||"")!==(r[k]||""));
    if(!diff.length)return toast("변경된 항목이 없습니다.");
    pending=r;
    $("changes").className=rel?"rel":"new";
    $("diff").innerHTML=diff.map(k=>"<section><b>"+fields[k]+"</b><p>기존　"+esc(original[k]||"—")+"</p><strong>변경　"+esc(r[k]||"—")+"</strong></section>").join("");
    $("changes").showModal();return;
  }
  if(!persist([...state.records,r]))return;
  if(rel){
    for(const k of ["beforeSlot","afterSlot","unitBarcode"])$(k).value="";
  }else{
    remember();
    for(const k of ["slotCode","wavelength","slotNumber","unitCategory","manualUnitName","memo"])$(k).value="";
    populateUnitNames();
  }
  dirty.delete(state.workMode);
  toast("저장했습니다. 다음 "+(rel?"유니트":"Slot")+"를 입력하세요.");
  $(rel?"unitBarcode":"slotCode").scrollIntoView({block:"nearest"});
}
function renderRecords(){
  const rows=state.records;
  const counts={all:rows.length,new:0,relocation:0};
  rows.forEach(r=>counts[kind(r)]++);
  document.querySelectorAll("[data-tab]").forEach(el=>{
    const k=el.dataset.tab;
    el.textContent=(types[k]||"전체")+" "+counts[k];el.setAttribute("aria-pressed",k===tab);
  });
  document.querySelectorAll("[data-type]").forEach(el=>{
    const k=el.dataset.type;el.disabled=!counts[k];el.textContent=types[k]+" "+counts[k]+"건";
  });
  $("deleteAllNewBtn").disabled=!counts.new;$("deleteAllRelocationBtn").disabled=!counts.relocation;
  const q=value("search").toLowerCase(),manage=!$("tools").hidden;
  $("rows").innerHTML=rows.map((r,i)=>{
    const k=kind(r);
    if(tab!=="all"&&tab!==k||q&&!Object.values(r).join(" ").toLowerCase().includes(q))return "";
    const location=k==="new"?[r.office,r.ring,r.slotNumber,r.wavelength].filter(Boolean).join(" · "):
      ([r.beforeOffice,r.beforeRing,r.beforeSlot].filter(Boolean).join(" · ")||r.beforeWavelength||"미입력")+" → "+
      ([r.afterOffice,r.afterRing,r.afterSlot].filter(Boolean).join(" · ")||r.afterWavelength||"미입력");
    return '<div class="entry '+k+'"><button data-edit="'+i+'"><span>'+types[k]+'</span><b>'+esc(r.unitName||"—")+'</b> '+esc(r.unitBarcode||r.slot||"—")+'<small>'+esc(location)+'</small></button>'+
      (manage?'<button class="danger" data-delete="'+i+'">삭제</button>':'')+'</div>';
  }).reverse().join("")||"<p>표시할 기록이 없습니다.</p>";
}
function runExport(k){
  const type=types[k];
  if(action==="preview")openRecordsPreview(type);
  else if(action==="excel")exportXLSX(type);
  else shareRecordText(type);
}
function init(){
  const pair=document.createElement("div");
  pair.className="double";
  const slotLabel=$("slotNumber").closest("label");
  slotLabel.before(pair);
  pair.append(slotLabel,$("wavelength").closest("label"));
  populateUnitNames();populateRelocationUnitNames();restoreLocal();
  $("rackCode").value=state.rack;$("shelfCode").value=state.shelf;
  text("version","v"+APP_VERSION);
  environmentCheck();updateUI();ensureScannerLibrary().catch(()=>{});
  for(const k of locationKeys)$(k).setAttribute("aria-label",fields[k]);
  $("newInstallModeBtn").onclick=()=>go("new");
  $("relocationModeBtn").onclick=()=>go("relocation");
  $("resetAllWorkBtn").onclick=()=>$("resetAllWorkDialog").showModal();
  $("resetAllWorkForm").onsubmit=e=>{
    if(e.submitter!==$("confirmResetAllWorkBtn"))return;
    if(persist([])){workResetGeneration++;clearInputs();updateUI();toast("초기화했습니다.");}
  };
  for(const mode of Object.keys(types)){
    $(mode).oninput=()=>dirty.add(mode);
    $(mode).onchange=e=>{
      dirty.add(mode);
      if(mode==="new"){
        if(e.target.type==="checkbox")updateUI();
        remember();
      }
    };
  }
  $("relocationUnitCategory").onchange=()=>populateRelocationUnitNames();
  $("unitBarcode").oninput=function(){this.value=this.value.toUpperCase().replace(/[\x00-\x1f\x7f]/g,"").slice(0,128);};
  $("scanUnitBarcodeBtn").onclick=()=>startScan("unitBarcode");
  $("saveRelocationBtn").onclick=saveSlot;
  $("commit").onclick=()=>{
    if(!pending||!original)return;
    $("changes").close();
    if(persist(state.records.map(r=>r===original?pending:r))){leaveEdit();toast("1건을 수정했습니다.");}
  };
  $("resetCurrentBtn").onclick=$("resetRelocationBtn").onclick=()=>{
    if(confirm("현재 입력값을 초기화할까요?")){
      resetFields(state.workMode);if(state.workMode==="new")remember();updateUI();
    }
  };
  $("search").oninput=renderRecords;
  if(isAndroidDevice()){
    document.querySelector(".exports").insertAdjacentHTML("beforeend",'<small style="grid-column:1/-1">카카오톡 공유 시 내용을 복사하고 XLSX를 저장합니다.</small>');
  }
  $("manage").onclick=()=>{$("tools").hidden=!$("tools").hidden;renderRecords();};
  $("relocationImportBtn").onclick=()=>$("relocationImportInput").click();
  $("relocationImportInput").onchange=function(){const f=this.files[0];this.value="";if(f)importRelocationXlsx(f);};
  function removeRows(test,label){
    if(confirm(label+" 삭제할까요? 복구할 수 없습니다.")&&persist(state.records.filter(r=>!test(r))))renderRecords();
  }
  $("deleteAllNewBtn").onclick=()=>removeRows(r=>kind(r)==="new","신규 증설 전체를");
  $("deleteAllRelocationBtn").onclick=()=>removeRows(r=>kind(r)==="relocation","재배치 전체를");
  $("ui").onclick=e=>{
    const btn=e.target.closest("button");if(!btn)return;
    const d=btn.dataset;
    if("dismiss" in d)btn.closest("dialog").close();
    if(d.scan)startScan(d.scan);
    if("back" in d||"list" in d||"cancel" in d){
      if(original){if(!dirty.has(state.workMode)||confirm("수정을 취소할까요?"))leaveEdit();return;}
      if("list" in d)listing();
      else{
        if("cancel" in d){
          if(!confirm("현재 입력값을 취소할까요?"))return;
          resetFields(state.workMode);if(state.workMode==="new")remember();
        }
        go("");
      }
    }
    if(d.tab){tab=d.tab;renderRecords();}
    if(d.edit)edit(state.records[+d.edit]);
    if(d.delete)removeRows(r=>r===state.records[+d.delete],"선택한 기록을");
    if(d.action){
      action=d.action;
      if(tab!=="all")return runExport(tab);
      $("choice").querySelector("h2").textContent={preview:"미리보기",share:"카카오톡 공유",excel:"XLSX 저장"}[action]+" · 작업 선택";
      $("choice").showModal();
    }
    if(d.type){$("choice").close();runExport(d.type);}
  };
  $("closeRecordsPreviewBtn").onclick=$("previewBackBtn").onclick=closeRecordsPreview;
  $("recordsPreviewModal").onclick=e=>{if(e.target===$("recordsPreviewModal"))closeRecordsPreview();};
  $("previewCsvBtn").onclick=()=>exportXLSX(previewFilterType);
  $("previewShareBtn").onclick=()=>shareRecordText(previewFilterType);
}

function showUpdateAvailable(worker,remoteVersion){
  pendingServiceWorker=worker||pendingServiceWorker;
  var dirty=hasUnsavedWork();
  text("updateMessage",dirty?"입력 중인 내용이 있습니다. 저장한 뒤 업데이트하세요.":"버전 "+(remoteVersion||"최신")+"을 적용할 수 있습니다.");
  $("applyUpdateBtn").textContent=dirty?"저장 후 업데이트":"지금 업데이트";
  $("updateResetBtn").classList.toggle("hidden",!dirty);
  show("updateBanner");
}
async function resetInputsForUpdate(){
  if(!hasUnsavedWork()){showUpdateAvailable(pendingServiceWorker);return;}
  if(!confirm("입력 중인 내용을 모두 초기화하시겠습니까?\n이미 저장된 신규 증설·재배치 데이터와 XLSX 파일은 삭제되지 않습니다."))return;
  await stopScanner(true);
  clearInputs(); updateUI(); showUpdateAvailable(pendingServiceWorker);
}
function activateWaitingWorker(force){
  if(hasUnsavedWork()&&!force){showUpdateAvailable(pendingServiceWorker);toast("입력 내용을 먼저 저장하거나 초기화해 주세요.");return;}
  if(pendingServiceWorker){pendingServiceWorker.postMessage({type:"SKIP_WAITING"});return;}
  location.reload();
}
async function checkAppVersion(){
  if(!navigator.onLine)return;
  try{
    var response=await fetch("./version.json?t="+Date.now(),{cache:"no-store"});
    if(!response.ok)return;
    var remote=await response.json();
    if(remote.version&&remote.version!==APP_VERSION){
      var reg=await navigator.serviceWorker.getRegistration();
      if(reg){
        await reg.update();
        if(reg.waiting)showUpdateAvailable(reg.waiting,remote.version);
        else if(reg.installing){reg.installing.addEventListener("statechange",function(){if(this.state==="installed")showUpdateAvailable(this,remote.version);});}
        else showUpdateAvailable(null,remote.version);
      }else showUpdateAvailable(null,remote.version);
    }
  }catch(e){console.log("업데이트 확인 생략:",e&&e.message||e);}
}
function registerServiceWorker(){
  if(!("serviceWorker" in navigator))return;
  navigator.serviceWorker.addEventListener("controllerchange",function(){
    if(updateReloading)return;updateReloading=true;location.reload();
  });
  navigator.serviceWorker.register("./sw.js",{updateViaCache:"none"}).then(function(reg){
    if(!reg)return;
    if(reg.waiting)showUpdateAvailable(reg.waiting);
    reg.addEventListener("updatefound",function(){
      var worker=reg.installing;if(!worker)return;
      worker.addEventListener("statechange",function(){
        if(worker.state==="installed"&&navigator.serviceWorker.controller)showUpdateAvailable(worker);
      });
    });
    reg.update().catch(function(){});
    checkAppVersion();
  }).catch(console.error);
}
$("applyUpdateBtn").addEventListener("click",function(){activateWaitingWorker(false);});
$("updateResetBtn").addEventListener("click",resetInputsForUpdate);
$("dismissUpdateBtn").addEventListener("click",function(){hide("updateBanner");});
window.addEventListener("load",registerServiceWorker);
window.addEventListener("pageshow",function(){checkAppVersion();});
document.addEventListener("visibilitychange",function(){if(!document.hidden)checkAppVersion();});
setInterval(checkAppVersion,5*60*1000);
document.addEventListener("visibilitychange",function(){if(document.hidden)stopScanner(true);});
window.addEventListener("pagehide",function(){stopScanner(true);});

init();
})();
