"use strict";

// Three.js r188 をネットから読み込み、終わったら main() を動かす
import("https://cdn.jsdelivr.net/npm/three@0.188.0/build/three.module.js").then(main, function (e) {
  showError("Three.jsを読み込めません。通信状態を確認してください。\n" + e);
});

function main(THREE) {

// ============================================================
// 1. 設定と状態
// ============================================================
var MAX_DISTANCE = 5.0;              // これより遠い点は表示しない(m)
var GRID_SIZE = 80;                  // 画面の短い辺で、距離を何か所読むか
var STEPS = [0.1, 0.2, 0.5];         // 線の間隔(m)

var mode = "";          // "ar"=カメラ  "demo"=見本  ""=開始画面
var session = null;     // ARのセッション
var stepLevel = 1;
var outline = false;    // false=空間の格子  true=輪郭と折れ目だけ
var blackBack = false;  // true=黒背景に線だけ
var paused = false;

// 指で回した視点（黒背景のとき、または一時停止中に使う）
var yaw = 0;
var pitch = 0;
var zoom = 1;
var pivot = 2;          // 回転の中心までの距離(m)

// カメラ映像に重ねている間は、線がずれるので回せない
function canRotate() { return paused || blackBack; }

function el(id) { return document.getElementById(id); }

// ============================================================
// 2. Three.js の準備
// ============================================================
var renderer = null;
var scene = null;
var camera = null;
var mesh = null;
var blackPlane = null;

function setupThree() {
  renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  renderer.setPixelRatio(1);          // 1にすると線が太く見える
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.xr.enabled = true;
  renderer.xr.setReferenceSpaceType("local");
  renderer.xr.setFramebufferScaleFactor(0.7);
  document.body.appendChild(renderer.domElement);

  scene = new THREE.Scene();
  camera = new THREE.PerspectiveCamera(60, window.innerWidth / window.innerHeight, 0.05, 100);

  // 形は三角形の面で作り、線は「面のどこを塗るか」をGPUで決めて描く
  mesh = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.ShaderMaterial({
    side: THREE.DoubleSide,
    uniforms: {
      uWorld: { value: new THREE.Matrix4() },   // カメラから見た位置 → 部屋の中の位置
      uStep: { value: 0.2 },
      uOutline: { value: false },
      uFill: { value: false },                  // true=線以外を黒く塗り、裏側の線を隠す
      uMax: { value: MAX_DISTANCE }
    },
    vertexShader: el("vs").textContent,
    fragmentShader: el("fs").textContent
  }));
  mesh.frustumCulled = false;
  mesh.matrixAutoUpdate = false;
  scene.add(mesh);

  // 画面全体を黒く塗る板（カメラ映像を隠す）
  blackPlane = new THREE.Mesh(
    new THREE.PlaneGeometry(2, 2),
    new THREE.ShaderMaterial({
      vertexShader: "void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }",
      fragmentShader: "void main() { gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0); }",
      depthTest: false,
      depthWrite: false
    })
  );
  blackPlane.frustumCulled = false;
  blackPlane.renderOrder = -1;
  scene.add(blackPlane);
}

window.addEventListener("resize", function () {
  if (renderer === null || mode === "ar") { return; }
  renderer.setSize(window.innerWidth, window.innerHeight);
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
});

// ============================================================
// 3. 距離から面を作る
//    getDepth(u, v) … 画面の位置(左上0,0 右下1,1)の距離(m)を返す関数。不明なら0
//    p              … カメラの投影行列(16個の数値)
//    点の座標は「カメラから見た位置」で作る
// ============================================================
var gridCols = 0;
var gridRows = 0;
var raw = null;           // 読んだままの距離
var depths = null;        // ならした距離
var positions = null;
var normals = null;       // 面の向き
var edges = null;
var triangles = null;
var validRatio = 0;       // 距離が取れた点の割合(0～1)
var centerDistance = 0;

// 点の数が変わったときだけ、入れ物を作り直す
function prepareGrid(cols, rows) {
  if (cols === gridCols && rows === gridRows) { return; }
  gridCols = cols;
  gridRows = rows;
  var count = (cols + 1) * (rows + 1);
  raw = new Float32Array(count);
  depths = new Float32Array(count);
  positions = new THREE.BufferAttribute(new Float32Array(count * 3), 3);
  normals = new THREE.BufferAttribute(new Float32Array(count * 3), 3);
  edges = new THREE.BufferAttribute(new Float32Array(count * 2), 2);
  triangles = new THREE.BufferAttribute(new Uint32Array(cols * rows * 6), 1);

  mesh.geometry.dispose();
  mesh.geometry = new THREE.BufferGeometry();
  mesh.geometry.setAttribute("position", positions);
  mesh.geometry.setAttribute("normal", normals);
  mesh.geometry.setAttribute("edge", edges);
  mesh.geometry.setIndex(triangles);
}

// 2点の距離が近く、同じ面とみなせるか
function isNear(da, db, limit) {
  if (da === 0 || db === 0) { return false; }
  return Math.abs(da - db) <= Math.min(da, db) * limit;
}

function updateGrid(getDepth, p) {
  // 3-1. マスがほぼ正方形になるように、縦横の数を決める
  var heightPerWidth = p[0] / p[5];
  if (heightPerWidth >= 1) {
    prepareGrid(GRID_SIZE, Math.round(GRID_SIZE * heightPerWidth));
  } else {
    prepareGrid(Math.round(GRID_SIZE / heightPerWidth), GRID_SIZE);
  }
  var width = gridCols + 1;
  var row, col, n, d;

  // 3-2. 距離を読む
  var validCount = 0;
  n = 0;
  for (row = 0; row <= gridRows; row++) {
    for (col = 0; col <= gridCols; col++) {
      d = getDepth(col / gridCols, row / gridRows);
      if (d > 0) { validCount++; }
      raw[n] = d > MAX_DISTANCE ? 0 : d;
      n++;
    }
  }
  validRatio = validCount / n;
  centerDistance = getDepth(0.5, 0.5);

  // 3-3. まわりの点と平均してざらつきを減らし、3Dの座標にする
  n = 0;
  for (row = 0; row <= gridRows; row++) {
    for (col = 0; col <= gridCols; col++) {
      var sum = 0;
      var count = 0;
      for (var y = Math.max(0, row - 1); y <= Math.min(gridRows, row + 1); y++) {
        for (var x = Math.max(0, col - 1); x <= Math.min(gridCols, col + 1); x++) {
          d = raw[y * width + x];
          if (isNear(raw[n], d, 0.06)) {
            sum += d;
            count++;
          }
        }
      }
      d = count > 0 ? sum / count : 0;
      depths[n] = d;
      positions.array[n * 3]     = (col / gridCols * 2 - 1 + p[8]) * d / p[0];
      positions.array[n * 3 + 1] = (1 - row / gridRows * 2 + p[9]) * d / p[5];
      positions.array[n * 3 + 2] = -d;
      n++;
    }
  }
  positions.needsUpdate = true;
  buildSurface();
}

// 3-4. 面の向き・ふち・折れ目を調べ、三角形でつなぐ
function buildSurface() {
  var width = gridCols + 1;
  var slider = el("cut").value / 100;
  var limit = 0.4 - slider * 0.37;       // 同じ面とみなす距離の差（割合）
  var bend = 0.9 - slider * 0.8;         // 折れ目とみなす曲がり具合
  var P = positions.array;
  var N = normals.array;
  var row, col, n;

  // n から step 方向へ、同じ面が続く範囲で最大2つ進んだ点
  function walk(n, step, room) {
    if (room < 1 || !isNear(depths[n], depths[n + step], limit)) { return n; }
    if (room < 2 || !isNear(depths[n + step], depths[n + step * 2], limit)) { return n + step; }
    return n + step * 2;
  }

  // 面の向き = 左右の差と上下の差に、垂直な方向
  for (row = 0; row <= gridRows; row++) {
    for (col = 0; col <= gridCols; col++) {
      n = row * width + col;
      var l = walk(n, -1, col) * 3;
      var r = walk(n, 1, gridCols - col) * 3;
      var t = walk(n, -width, row) * 3;
      var b = walk(n, width, gridRows - row) * 3;
      var ax = P[r] - P[l], ay = P[r + 1] - P[l + 1], az = P[r + 2] - P[l + 2];
      var bx = P[t] - P[b], by = P[t + 1] - P[b + 1], bz = P[t + 2] - P[b + 2];
      var nx = ay * bz - az * by;
      var ny = az * bx - ax * bz;
      var nz = ax * by - ay * bx;
      var len = Math.sqrt(nx * nx + ny * ny + nz * nz);
      if (len === 0) { nz = 1; len = 1; }
      N[n * 3] = nx / len;
      N[n * 3 + 1] = ny / len;
      N[n * 3 + 2] = nz / len;
    }
  }

  // 2点の面の向きの違い(0=同じ 1=直角)
  function turn(a, b) {
    return 1 - (N[a * 3] * N[b * 3] + N[a * 3 + 1] * N[b * 3 + 1] + N[a * 3 + 2] * N[b * 3 + 2]);
  }

  // となりが自分より遠くへ飛んでいれば、手前側のふち
  function isEdge(n, step, room) {
    if (room < 1 || depths[n] === 0) { return false; }
    var d = depths[n + step];
    return d > depths[n] && !isNear(depths[n], d, limit);
  }

  var used = 0;
  for (row = 0; row <= gridRows; row++) {
    for (col = 0; col <= gridCols; col++) {
      n = row * width + col;
      var edge = isEdge(n, -1, col) || isEdge(n, 1, gridCols - col) ||
                 isEdge(n, -width, row) || isEdge(n, width, gridRows - row);
      var change = Math.max(
        turn(walk(n, -1, col), walk(n, 1, gridCols - col)),
        turn(walk(n, -width, row), walk(n, width, gridRows - row))
      );
      edges.array[n * 2] = edge ? 1 : 0;
      edges.array[n * 2 + 1] = Math.min(1, change / bend * 0.5);

      if (col < gridCols && row < gridRows) {
        addTriangle(n, n + width, n + 1);
        addTriangle(n + 1, n + width, n + width + 1);
      }
    }
  }

  function addTriangle(a, b, c) {
    if (!isNear(depths[a], depths[b], limit)) { return; }
    if (!isNear(depths[b], depths[c], limit)) { return; }
    if (!isNear(depths[c], depths[a], limit)) { return; }
    triangles.array[used] = a;
    triangles.array[used + 1] = b;
    triangles.array[used + 2] = c;
    used += 3;
  }

  normals.needsUpdate = true;
  edges.needsUpdate = true;
  triangles.needsUpdate = true;
  mesh.geometry.setDrawRange(0, used);
}

// ============================================================
// 4. 毎フレームの処理
// ============================================================
var updateCount = 0;
var fps = 0;
var lastInfoTime = 0;
var depthError = "";

function loop(time, frame) {
  if (mode === "ar") { stepAr(frame); }
  if (mode === "demo") { stepDemo(time); }
  if (mode === "") { return; }

  blackPlane.visible = canRotate();
  mesh.material.uniforms.uFill.value = canRotate();
  mesh.material.uniforms.uOutline.value = outline;
  mesh.material.uniforms.uStep.value = STEPS[stepLevel];
  renderer.render(scene, camera);

  if (time - lastInfoTime > 500) {
    fps = updateCount * 1000 / (time - lastInfoTime);
    updateCount = 0;
    lastInfoTime = time;
    showInfo();
  }
}

function stepAr(frame) {
  if (!frame) { return; }
  var pose = frame.getViewerPose(renderer.xr.getReferenceSpace());
  if (!pose) { return; }
  var view = pose.views[0];

  if (paused) {
    placeMesh(view.transform.matrix);
    return;
  }

  var info = null;
  try {
    info = frame.getDepthInformation(view);
    depthError = "";
  } catch (e) {
    depthError = e.name + ": " + e.message;
  }
  if (!info) { return; }

  updateGrid(function (u, v) { return info.getDepthInMeters(u, v); }, view.projectionMatrix);
  mesh.material.uniforms.uWorld.value.fromArray(view.transform.matrix);
  placeMesh(view.transform.matrix);
  updateCount++;
}

// 面を置く。cameraMatrix=カメラの位置と向き。回せる状態なら、指で回した分を加える
function placeMesh(cameraMatrix) {
  mesh.matrix.fromArray(cameraMatrix);
  if (canRotate()) {
    var m = new THREE.Matrix4();
    mesh.matrix.multiply(m.makeTranslation(0, 0, -pivot * zoom));
    mesh.matrix.multiply(m.makeRotationX(pitch));
    mesh.matrix.multiply(m.makeRotationY(yaw));
    mesh.matrix.multiply(m.makeTranslation(0, 0, pivot));
  }
  mesh.matrixWorldNeedsUpdate = true;
}

function showInfo() {
  var text = "";
  if (paused) {
    text = "一時停止中";
  } else {
    text = "更新 " + fps.toFixed(0) + " fps";
  }
  if (centerDistance > 0) {
    text += "\n中央 " + centerDistance.toFixed(2) + " m";
  } else {
    text += "\n中央 -- m";
  }
  text += "\n深度 " + Math.round(validRatio * 100) + " %";
  el("info").innerText = text;

  var hint = "";
  if (mode === "ar" && !paused) {
    if (session !== null && !hasDepth(session)) {
      hint = "ARは起動しましたが、深度機能が使えません。\nこの画面を撮って知らせてください。\n" + getSessionText(session);
    } else if (depthError !== "") {
      hint = "深度の取得でエラー\n" + depthError;
    } else if (validRatio < 0.1) {
      hint = "スマホをゆっくり左右に動かしてください";
    }
  }
  el("hint").innerText = hint;
  el("hint").classList.toggle("hide", hint === "");
}

// ============================================================
// 5. カメラ(AR)の開始
// ============================================================
function hasDepth(s) {
  return s.enabledFeatures && s.enabledFeatures.indexOf("depth-sensing") >= 0;
}

function getSessionText(s) {
  return "有効な機能: " + (s.enabledFeatures ? s.enabledFeatures.join(", ") : "不明");
}

async function startAr() {
  showMessage("");
  var step = "ARの起動";
  try {
    if (!navigator.xr) {
      throw new Error("このブラウザにはWebXRがありません。HTTPSのURLを、AndroidのChromeで開いてください。");
    }
    // 深度は optional にする。使えない端末でもARは起動し、どこで止まったか分かる
    var newSession = await navigator.xr.requestSession("immersive-ar", {
      optionalFeatures: ["depth-sensing", "dom-overlay"],
      depthSensing: {
        usagePreference: ["cpu-optimized"],
        dataFormatPreference: ["luminance-alpha", "float32"]
      },
      domOverlay: { root: el("ui") }
    });
    session = newSession;
    session.addEventListener("end", function () {
      session = null;
      showStart();
    });
    step = "描画の準備";
    showScreen("ar");
    camera.position.set(0, 0, 0);
    await renderer.xr.setSession(session);
  } catch (e) {
    if (session !== null) { session.end(); }
    showMessage(step + "で止まりました。\n" + e.name + ": " + e.message);
  }
}

// ============================================================
// 6. 見本（カメラなし）: 床・奥の壁・箱・球の距離を計算で作る
// ============================================================
function stepDemo(time) {
  if (!paused) {
    var eyeX = Math.sin(time / 1500) * 0.35;
    camera.position.set(eyeX, 1.3, 0);
    camera.updateMatrixWorld();
    var p = camera.projectionMatrix.elements;
    updateGrid(function (u, v) {
      return demoDepth(eyeX, (u * 2 - 1) / p[0], (1 - v * 2) / p[5]);
    }, p);
    mesh.material.uniforms.uWorld.value.copy(camera.matrixWorld);
    updateCount++;
  }
  placeMesh(camera.matrixWorld.elements);
}

// ============================================================
// 7. 画面の切り替えとボタン
// ============================================================
function showMessage(text) {
  el("message").innerText = text;
  el("message").classList.toggle("hide", text === "");
}

function showScreen(newMode) {
  mode = newMode;
  paused = false;
  blackBack = false;
  resetView();
  validRatio = 0;
  centerDistance = 0;
  depthError = "";
  mesh.geometry.setDrawRange(0, 0);
  el("start").classList.add("hide");
  el("ui").classList.remove("hide");
  showButtons();
  showInfo();
}

function showStart() {
  mode = "";
  el("ui").classList.add("hide");
  el("start").classList.remove("hide");
}

function showButtons() {
  el("btnBack").innerText = blackBack ? "背景: 黒" : "背景: カメラ";
  el("btnLine").innerText = outline ? "線: 輪郭" : "線: 格子";
  el("btnStep").innerText = "間隔: " + STEPS[stepLevel] * 100 + "cm";
  el("btnStep").disabled = outline;
  el("btnStep").style.opacity = outline ? 0.4 : 1;
  el("cutName").innerText = outline ? "輪郭の出やすさ" : "段差で切り離す";
  el("btnPause").innerText = paused ? "再開" : "一時停止";
  el("btnReset").disabled = !canRotate();
  el("btnReset").style.opacity = canRotate() ? 1 : 0.4;
  el("btnBack").disabled = paused;
  el("btnBack").style.opacity = paused ? 0.4 : 1;
  el("cross").classList.toggle("hide", canRotate());
}

function resetView() {
  yaw = 0;
  pitch = 0;
  zoom = 1;
}

// 見えている点の平均距離。ここを中心に回す
function averageDistance() {
  if (depths === null) { return 2; }
  var sum = 0;
  var count = 0;
  for (var i = 0; i < depths.length; i++) {
    if (depths[i] > 0) {
      sum += depths[i];
      count++;
    }
  }
  return count > 0 ? sum / count : 2;
}

el("startAr").addEventListener("click", startAr);

el("startDemo").addEventListener("click", function () {
  showMessage("");
  showScreen("demo");
});

el("quit").addEventListener("click", function () {
  if (session !== null) {
    session.end();
  } else {
    showStart();
  }
});

el("btnBack").addEventListener("click", function () {
  blackBack = !blackBack;
  resetView();
  if (blackBack) {
    // 立体と分かるように、少し斜めから始める
    yaw = 0.4;
    pitch = 0.3;
    pivot = averageDistance();
  }
  showButtons();
});

el("btnLine").addEventListener("click", function () {
  outline = !outline;
  showButtons();
});

el("btnStep").addEventListener("click", function () {
  stepLevel = (stepLevel + 1) % STEPS.length;
  showButtons();
});

el("btnPause").addEventListener("click", function () {
  if (depths === null) { return; }
  paused = !paused;
  if (!blackBack) {
    resetView();
    pivot = averageDistance();
  }
  showButtons();
  showInfo();
});

el("btnReset").addEventListener("click", resetView);

el("cut").addEventListener("input", function () {
  if (depths !== null) { buildSurface(); }
});

// 指の操作（黒背景のとき、または一時停止中）: 1本=回す、2本=拡大縮小
var touches = {};

function touchDistance() {
  var ids = Object.keys(touches);
  var a = touches[ids[0]];
  var b = touches[ids[1]];
  return Math.hypot(a.x - b.x, a.y - b.y);
}

el("ui").addEventListener("pointerdown", function (e) {
  if (e.target !== el("ui")) { return; }
  touches[e.pointerId] = { x: e.clientX, y: e.clientY };
});

window.addEventListener("pointermove", function (e) {
  var t = touches[e.pointerId];
  if (!t) { return; }
  var count = Object.keys(touches).length;
  var before = 0;
  if (count === 2) { before = touchDistance(); }
  var moveX = e.clientX - t.x;
  var moveY = e.clientY - t.y;
  t.x = e.clientX;
  t.y = e.clientY;
  if (!canRotate()) { return; }
  if (count === 1) {
    yaw += moveX * 0.008;
    pitch += moveY * 0.008;
    pitch = Math.max(-1.57, Math.min(1.57, pitch));
  }
  if (count === 2 && touchDistance() > 0) {
    zoom *= before / touchDistance();
    zoom = Math.max(0.2, Math.min(5, zoom));
  }
});

function touchEnd(e) { delete touches[e.pointerId]; }
window.addEventListener("pointerup", touchEnd);
window.addEventListener("pointercancel", touchEnd);

// ============================================================
// 8. 対応状況の確認と開始
// ============================================================
function addCheck(name, result) {
  var row = el("checks").insertRow();
  row.insertCell().innerText = name;
  row.insertCell().innerText = result;
}

async function checkDevice() {
  addCheck("HTTPS", window.isSecureContext ? "OK" : "NG（HTTPSのURLで開いてください）");
  addCheck("WebXR", navigator.xr ? "OK" : "NG（このブラウザでは使えません）");
  if (navigator.xr) {
    var text = "";
    try {
      var ok = await navigator.xr.isSessionSupported("immersive-ar");
      text = ok ? "OK" : "NG（「Google Play開発者サービス（AR）」を確認）";
    } catch (e) {
      text = "NG（" + e.name + ": " + e.message + "）";
    }
    addCheck("AR（ARCore）", text);
  }
  addCheck("深度", "開始後に判定します");
}

showMessage("");
try {
  setupThree();
  addCheck("WebGL", "OK");
  renderer.setAnimationLoop(loop);
} catch (e) {
  addCheck("WebGL", "NG");
  showMessage("WebGLを開始できません。\n" + e.name + ": " + e.message);
}
checkDevice();

} // main の終わり
