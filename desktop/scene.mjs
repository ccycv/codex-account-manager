import * as T from 'three';
import {GLTFLoader} from 'three/addons/loaders/GLTFLoader.js';

const TAU = Math.PI * 2;
const palette = [0x58ffbc, 0x5cbdff, 0xf6bf65, 0xc3a3ff, 0x65efef, 0xf98b86, 0x9fef7b, 0x76a6ff];
const up = new T.Vector3(0, 1, 0);
const vertex = (angle, radius, height) => new T.Vector3(radius * Math.sin(angle), height, radius * Math.cos(angle));

function glowMap() {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 128;
  const ctx = canvas.getContext('2d');
  const stops = ctx.createRadialGradient(64, 64, 0, 64, 64, 64);
  for (const [at, alpha] of [[0, 1], [.12,.66], [.28,.33], [.6,.085], [1,0]]) {
    stops.addColorStop(at, 'rgba(255,255,255,' + alpha + ')');
  }
  ctx.fillStyle = stops;
  ctx.fillRect(0,0,128,128);
  return new T.CanvasTexture(canvas);
}

function line(points, color, opacity) {
  return new T.Line(new T.BufferGeometry().setFromPoints(points), new T.LineBasicMaterial({
    color, transparent: true, opacity, depthWrite: false, blending: T.AdditiveBlending,
  }));
}

// One luminous satellite per active turn, capped to keep a busy machine readable.
// Focused turns are always placed in the visible set. Only measured
// local scan deltas can trigger the launch wave.
window.createRelay = async container => {
  const renderer = new T.WebGLRenderer({alpha:true, antialias:true, powerPreference:'low-power'});
  renderer.setClearColor(0,0);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.65));
  const el = renderer.domElement;
  const world = new T.Scene();
  const camera = new T.OrthographicCamera(-1,1,1,-1,.1,30);
  camera.position.set(0, 1.69, 4.65);
  camera.lookAt(0,.55,0);
  const {scene} = await new GLTFLoader().loadAsync('/assets/relay.glb');
  world.add(scene);
  const object = name => scene.getObjectByName(name);
  const pilot = object('Suspension'), rotor = object('Rotor'), bezel = object('Bezel');
  const helm = object('Helm'), port = object('Port'), starboard = object('Starboard');
  const bind = [helm, port, starboard].map(bone => bone.quaternion.clone());
  const mint = 0x32ffb3;
  const glow = glowMap();
  function halo(color, size, alpha, parent, x=0, y=0, z=0) {
    const light = new T.Sprite(new T.SpriteMaterial({
      map:glow, color, blending:T.AdditiveBlending, transparent:true, depthWrite:false, opacity:alpha,
    }));
    light.scale.setScalar(size);
    light.position.set(x,y,z);
    parent.add(light);
    return light;
  }

  scene.traverse(part => {
    if (!part.isMesh) return;
    if (part.material.name === 'Porcelain') {
      const mat = part.material;
      mat.roughness = .53;
      mat.metalness = .06;
      // Preserve the baked decal detail and brighten only the jade LEDs.
      mat.onBeforeCompile = shader => {
        shader.fragmentShader = shader.fragmentShader.replace('#include <emissivemap_fragment>', `
          #include <emissivemap_fragment>
          float lamp = smoothstep(0.08,0.42,diffuseColor.g - diffuseColor.r * 1.35);
          totalEmissiveRadiance += vec3(0.13,0.94,0.56) * lamp;
        `);
      };
    }
  });

  world.add(new T.HemisphereLight(0xdcf5ff,0x45736b,1.3));
  function sun(color, power, x,y,z) {
    const lamp = new T.DirectionalLight(color,power);
    lamp.position.set(x,y,z);
    world.add(lamp);
    return lamp;
  }
  sun(0xfffcf4,2.24,-3,5,4);
  sun(0x9cdbff,1.13,4,2,2);
  sun(0x57ffcb,3.8,1,2,-3);
  const lift = new T.PointLight(0x46ffbf,.042,1.1,1.8);
  lift.position.set(0,.075,.22);
  world.add(lift);
  const core = halo(mint,.99,.62,world,0,.098,.01);
  const mist = halo(0x23dbb3,2.32,.19,world,0,.66,-.76);
  const grid = new T.Group();
  world.add(grid);
  const ring = (radius,y,color,alpha) => line(Array.from({length:161},(_,i) => vertex(i*TAU/160,radius,y)),color,alpha);
  for (const r of [.73,.762,1.14,1.39,1.78,2.26,2.95]) grid.add(ring(r,-.077,mint,r < 1 ? .33 : .105));
  for (let i=0; i<96; i++) {
    const a = i * TAU / 96;
    grid.add(line([vertex(a,.79,-.077),vertex(a,i%8 ? .815 : .89,-.077)],mint,i%8 ? .29 : .68));
  }
  // Combine stationary ticks and rings into a single draw call.
  const tickPos = [], tickColors = [];
  for (const part of [...grid.children]) {
    const a = part.geometry.getAttribute('position');
    const c = part.material.color.multiplyScalar(part.material.opacity);
    for (let i = 1; i < a.count; i++) for (const j of [i-1, i]) {
      tickPos.push(a.getX(j), a.getY(j), a.getZ(j));
      tickColors.push(c.r,c.g,c.b);
    }
    grid.remove(part);
    part.geometry.dispose();
    part.material.dispose();
  }
  const lines = new T.BufferGeometry();
  lines.setAttribute('position', new T.Float32BufferAttribute(tickPos,3));
  lines.setAttribute('color', new T.Float32BufferAttribute(tickColors,3));
  grid.add(new T.LineSegments(lines, new T.LineBasicMaterial({vertexColors:true,transparent:true,opacity:.48,
    blending:T.AdditiveBlending, depthWrite:false})));
  const wave = ring(1,.018,mint,0);
  world.add(wave);

  const stars = new T.BufferGeometry();
  const points = [];
  for (let i=0; i<180; i++) points.push((Math.random()-.5)*5.5, Math.random()*1.25-.35, Math.random()*-2);
  stars.setAttribute('position',new T.Float32BufferAttribute(points,3));
  const dust = new T.Points(stars,new T.PointsMaterial({color:0x9dffe7,size:1.55,transparent:true,opacity:.45,depthWrite:false}));
  world.add(dust);

  const satellites = palette.map((color,i) => {
    const group = new T.Group();
    const gem = new T.Mesh(new T.IcosahedronGeometry(.044,0), new T.MeshStandardMaterial({
      color, emissive:color, emissiveIntensity:.75, roughness:.25, metalness:.5, flatShading:true,
    }));
    const guide = new T.Mesh(new T.TorusGeometry(.074,.003,6,40), new T.MeshBasicMaterial({color}));
    const target = new T.Mesh(new T.SphereGeometry(.109,12,8),new T.MeshBasicMaterial({visible:false}));
    target.userData.index = i;
    const aura = halo(color,.389,.72,group);
    const packet = halo(color,.146,.98,world);
    const cable = line(Array.from({length:41},()=>new T.Vector3()),color,.4);
    cable.frustumCulled = false;
    group.add(gem,guide,target);
    world.add(group,cable);
    const curve = new T.CubicBezierCurve3();
    return {group, target, guide, gem, aura, packet, cable, curve};
  });

  const mouse = new T.Vector2();
  const ray = new T.Raycaster();
  let radius = 1.16, active = [], selected, power = 0, show = false, paused = false, onscreen = true;
  let running = false, targets = [], lost = false;
  let clock = 0, pulse = -4, yaw = -.29, tilt = 0, previous = 0, tick = 0, request;
  let pointer = false, hovered = -1, action = -4;
  const position = new T.Vector3(), rotation = new T.Quaternion(), pitch = new T.Vector3(1,0,0);
  function frame() {
    const speed = running ? 1 : .26;
    const boost = Math.max(0, 1 - (clock - pulse) / 1.16);
    const nod = Math.max(0, 1 - (clock - action) / 1.36);
    const ease = paused ? 0 : .108;
    const focusAngle = active.indexOf(selected);
    const heading = focusAngle < 0 ? -.29 : focusAngle%2 ? .265 : -.265;
    yaw += ((pointer ? mouse.x*.54 : heading + Math.sin(clock*.68)*.12) - yaw) * ease;
    tilt += ((pointer ? -mouse.y*.19 : Math.sin(clock*.91)*.042) - tilt) * ease;
    pilot.position.y = .176 + .028 * Math.sin(clock*2.35) + .043*boost + nod*.08;
    pilot.rotation.y = yaw*.72 + Math.sin(clock*.66)*.037;
    pilot.rotation.z = Math.cos(clock*1.14)*.033;
    helm.quaternion.copy(bind[0]).premultiply(rotation.setFromAxisAngle(up,yaw*.51));
    helm.quaternion.premultiply(rotation.setFromAxisAngle(pitch,tilt+.026 + .14*nod*Math.sin(nod*11)));
    port.quaternion.copy(bind[1]).premultiply(rotation.setFromAxisAngle(pitch, -.06-.086*Math.sin(clock*2.2)-.14*boost));
    starboard.quaternion.copy(bind[2]).premultiply(rotation.setFromAxisAngle(pitch, -.04+.082*Math.cos(clock*2)-.23*nod));
    bezel.rotation.y = tick*.108;
    rotor.rotation.y = -tick*.37;
    grid.rotation.y = -tick*.047;
    lift.intensity = .031+.009*Math.sin(clock*2.35)+.021*power+.09*boost;
    core.material.opacity = .42+.13*Math.cos(clock*2.35)+.28*boost;
    mist.material.opacity = .13+.055*speed;
    dust.position.y = .02*Math.sin(clock*.37);
    wave.visible = boost>0;
    wave.scale.setScalar(.52+1.6*(1-boost));
    wave.material.opacity = boost*.86;
    satellites.forEach(({group,guide,gem,aura,packet,cable,curve},i) => {
      group.visible = cable.visible = packet.visible = !!active[i];
      if (!group.visible) return;
      const side = i%2 ? 1 : -1;
      const rank = Math.floor(i/2);
      const phase = clock*(.66+i*.02) + i*1.85;
      const chosen = selected === active[i] || i === hovered;
      const spread = Math.max(.02, Math.min(.32, radius - .74));
      group.position.set(side*(Math.min(.83, radius - spread) + rank%2 * spread + Math.sin(phase)*.029),
        [.795,.495,.21,1.08][rank]+.047*Math.cos(phase), .08*Math.sin(phase*1.41));
      guide.quaternion.copy(camera.quaternion);
      guide.rotateY(.45*Math.sin(phase*.82));
      guide.scale.setScalar(chosen ? 1.35 : .93);
      gem.rotation.set(phase*1.12,phase,0);
      gem.scale.setScalar(chosen ? 1.29 : 1);
      aura.material.opacity = chosen ? .97 : .55;
      const x = group.position.x;
      curve.v0.set(side*(.38+.05*rank),.032,.22-.17*rank);
      curve.v1.set(x*.94,.02,.28-.16*rank);
      curve.v2.set(x*1.1,group.position.y*.51,-.08);
      curve.v3.copy(group.position);
      const attr = cable.geometry.attributes.position;
      for (let j=0; j<attr.count; j++) {
        curve.getPoint(j/(attr.count-1),position);
        attr.setXYZ(j,position.x,position.y,position.z);
      }
      attr.needsUpdate = true;
      cable.material.opacity = (chosen ? .63 : .32) + .23*boost;
      curve.getPoint((tick*(.46+.08*i)+.28*i)%1,packet.position);
      packet.scale.setScalar(.135+.16*boost);
    });
    renderer.render(world,camera);
  }

  function run(now) {
    if (!show || !onscreen || paused || lost) return;
    request = requestAnimationFrame(run);
    const interval = running || pointer || clock - action < 1.5 ? 1000/30 : 1000/16;
    if (now - previous < interval-1) return;
    const dt = Math.min((now-previous)/1000,.08);
    previous = now;
    clock += dt;
    tick += dt*(running ? 1 + .75*power : .24);
    frame();
  }
  function schedule() {
    cancelAnimationFrame(request);
    if (!show || !onscreen || lost) return;
    frame();
    if (!paused) request = requestAnimationFrame(run);
  }
  function resize() {
    const width=container.clientWidth, height=container.clientHeight;
    if (!width || !height) return;
    renderer.setSize(width,height,false);
    // Keep orbits between the readouts even in a tall or expanded window.
    const size = Math.max(1.62, 3.84*height/width);
    const panels = container.parentElement;
    const inset = Math.min(panels.querySelector('.focus-hud').offsetLeft - width/2,
      width/2 - panels.querySelector('.readout').offsetWidth);
    radius = width <= 722 && container.offsetHeight <= 226 ? 1.14 : Math.max(.62, inset*size/height - .095);
    camera.top = size/2;
    camera.bottom = -camera.top;
    camera.right = camera.top*width/height;
    camera.left = -camera.right;
    camera.updateProjectionMatrix();
    schedule();
  }
  function pick(e) {
    const box = el.getBoundingClientRect();
    mouse.set((e.clientX-box.left)*2/box.width-1, 1-(e.clientY-box.top)*2/box.height);
    ray.setFromCamera(mouse,camera);
    const hit = ray.intersectObjects(targets,false)[0];
    return hit?.object.userData.index ?? -1;
  }
  el.addEventListener('pointermove', e => {pointer = true; hovered = pick(e); el.style.cursor = hovered >= 0 ? 'pointer' : 'default';});
  el.addEventListener('pointerleave', () => {pointer = false; hovered = -1;});
  el.addEventListener('click', e => {
    const index = pick(e);
    if (index >= 0) api.onSelect?.(active[index]);
    else if (!paused) action = clock;
  });
  el.addEventListener('webglcontextlost', () => {lost=true; container.classList.remove('ready'); cancelAnimationFrame(request);});
  el.addEventListener('webglcontextrestored', () => {lost=false; container.classList.add('ready'); schedule();});
  const api = {
    colors: palette.map(color => '#' + color.toString(16).padStart(6,'0')),
    motion(on, stop) {show = on; paused = stop; schedule();},
    update(slots, id, launch, tokens) {
      selected = id;
      active = slots;
      targets = satellites.filter((_, i) => !!active[i]).map(s => s.target);
      running = targets.length > 0;
      power = Math.min(Math.log10(1+tokens)/7,1);
      if (launch && !paused && show && onscreen) pulse = clock;
      schedule();
    },
  };
  container.append(el);
  new ResizeObserver(resize).observe(container);
  new IntersectionObserver(([entry]) => {onscreen=entry.isIntersecting;schedule();}).observe(container);
  resize();
  return api;
};
