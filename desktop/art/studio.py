"""Build the animated pilot rig and its segmented charging dock in Blender 5.
blender -b --factory-startup --python desktop/art/studio.py -- robot.glb [--render]
"""
import math
from math import cos, sin, pi
from pathlib import Path
import sys
import bpy
from mathutils import Vector

args = sys.argv[sys.argv.index('--') + 1:]
assets = Path(__file__).resolve().parents[2] / 'codex-account-manager/web/assets'
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
bpy.ops.import_scene.gltf(filepath=str(Path(args[0]).resolve()))
pilot = next(obj for obj in scene.objects if obj.type == 'MESH')
pilot.name = pilot.data.name = 'Pilot'
pilot.data.materials[0].name = 'Porcelain'
pilot.rotation_mode = 'XYZ'
pilot.rotation_euler.z = -pi / 2
bpy.context.view_layer.objects.active = pilot
bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)

# Blend the seal between shell and body. Arms share a continuous mesh with the torso.
bpy.ops.object.armature_add(enter_editmode=True)
rig = bpy.context.object
rig.name = rig.data.name = 'Suspension'
root = rig.data.edit_bones[0]
root.name = 'Hull'
root.head, root.tail = (0, 0, 0), (0, 0, .4)
for name, x, z in [('Helm', 0, .44), ('Port', -.2, .37), ('Starboard', .2, .37)]:
    bone = rig.data.edit_bones.new(name)
    bone.head, bone.tail, bone.parent = (x, 0, z), (x, 0, z + .2), root
bpy.ops.object.mode_set(mode='OBJECT')
pilot.parent = rig
pilot.modifiers.new('Rig', 'ARMATURE').object = rig
groups = {bone.name: pilot.vertex_groups.new(name=bone.name) for bone in rig.data.bones}


def ramp(x, low, high):
    t = min(1, max(0, (x - low) / (high - low)))
    return t * t * (3 - 2 * t)


for v in pilot.data.vertices:
    x, y, z = v.co
    head = ramp(z, .425, .462)
    arm = (1 - head) * ramp(abs(x), .184, .244) * ramp(z, .136, .175)
    groups['Hull'].add([v.index], max(0, 1 - head - arm), 'REPLACE')
    if head:
        groups['Helm'].add([v.index], head, 'REPLACE')
    if arm:
        groups['Port' if x < 0 else 'Starboard'].add([v.index], arm, 'REPLACE')


def material(name, color, metal, rough, emit=0):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    s = m.node_tree.nodes.get('Principled BSDF')
    s.inputs['Base Color'].default_value = (*color, 1)
    s.inputs['Metallic'].default_value = metal
    s.inputs['Roughness'].default_value = rough
    if emit:
        s.inputs['Emission Color'].default_value = (*color, 1)
        s.inputs['Emission Strength'].default_value = emit
    return m


basalt = material('Basalt', (.017, .032, .046), .46, .29)
steel = material('Titanium', (.106, .164, .20), .68, .28)
enamel = material('Enamel', (.52, .65, .68), .26, .24)
jade = material('Jade', (.015, .95, .53), .10, .22, 2.8)
amber = material('Signal', (1, .30, .024), .16, .29, .8)
ice = material('Ion', (.12, .68, 1), .10, .26, 2.2)


class Lathe:
    """Independent, concentric components with chamfered machined profiles."""
    def __init__(self):
        self.vertices, self.faces, self.mats, self.indices = [], [], [], []

    def arc(self, mat, r1, r2, z, h, start=0, angle=2*pi, bevel=.002):
        if mat not in self.mats:
            self.mats.append(mat)
        full = abs(angle - 2*pi) < 1e-5
        sides = max(1, round(112 * angle / (2*pi)))
        b = min(bevel, h*.4, (r2-r1)*.4)
        section = [(r1+b, z), (r2-b, z), (r2, z+b), (r2, z+h-b),
                   (r2-b, z+h), (r1+b, z+h), (r1, z+h-b), (r1, z+b)]
        if not b:
            section = [(r1, z), (r2, z), (r2, z+h), (r1, z+h)]
        base, count, before = len(self.vertices), len(section), len(self.faces)
        for i in range(sides + int(not full)):
            a = start + i * angle / sides
            self.vertices += [(r*cos(a), r*sin(a), zz) for r, zz in section]
        for i in range(sides):
            left = base + i * count
            right = base + ((i + 1) % sides if full else i + 1) * count
            for j in range(count):
                k = (j + 1) % count
                self.faces.append((left+j, right+j, right+k, left+k))
        if not full:
            self.faces.extend((tuple(range(base, base+count)),
                               tuple(reversed(range(base+sides*count, base+(sides+1)*count)))))
        self.indices.extend([self.mats.index(mat)] * (len(self.faces)-before))

    def make(self, name):
        mesh = bpy.data.meshes.new(name)
        mesh.from_pydata(self.vertices, [], self.faces)
        for mat in self.mats:
            mesh.materials.append(mat)
        for face, m in zip(mesh.polygons, self.indices):
            face.material_index = m
        obj = bpy.data.objects.new(name, mesh)
        bpy.context.collection.objects.link(obj)
        return obj


# The glTF origin is the centre of the landing pad. Each band can rotate independently.
dock, turbine, bezel = Lathe(), Lathe(), Lathe()
dock.arc(basalt, .001, .56, -.112, .092, bevel=.025)
dock.arc(steel, .39, .648, -.081, .062, bevel=.012)
dock.arc(basalt, .47, .658, -.064, .052, bevel=.009)
dock.arc(jade, .65, .66, -.045, .008)
dock.arc(steel, .001, .284, -.029, .028, bevel=.005)
dock.arc(basalt, .001, .24, -.002, .005)
dock.arc(jade, .239, .246, .001, .004)
dock.arc(jade, .125, .129, .003, .002)
dock.arc(basalt, .284, .483, -.029, .016)
dock.arc(steel, .464, .474, -.016, .017)
for i in range(60):
    a = i * 2*pi/60
    dock.arc(ice if i % 15 == 0 else steel, .168 if i % 5 == 0 else .19,
             .21, .003, .002, a, .015, 0)
for i in range(24):
    a = i * pi/12
    turbine.arc(steel if i % 3 else enamel, .316, .427, -.011, .018, a, .235, .004)
    turbine.arc(jade if i % 6 else amber, .436, .447, -.006, .01, a, .231)
    turbine.arc(basalt, .355, .416, .007, .002, a + .1, .03, 0)
    if i % 6 == 0:
        turbine.arc(amber, .308, .333, .007, .004, a, .224)
for i in range(12):
    a = i*pi/6
    bezel.arc(steel, .484, .612, -.015, .037, a, .495, .008)
    bezel.arc(basalt, .494, .60, .021, .01, a+.009, .477)
    bezel.arc(enamel if i % 3 else steel, .508, .599, .03, .014, a+.02, .456, .004)
    bezel.arc(jade if i % 3 else ice, .609, .619, .006, .011, a+.022, .448)
    bezel.arc(amber if i % 3 == 0 else basalt, .536, .582, .044, .003, a+.06, .038)
    bezel.arc(basalt, .54, .58, .044, .003, a+.431, .012)
    bezel.arc(steel, .602, .653, -.014, .03, a-.012, .028)
dock.make('Dock')
turbine.make('Rotor')
bezel.make('Bezel')
bpy.ops.object.select_all(action='SELECT')
bpy.ops.export_scene.gltf(filepath=str(assets/'relay.glb'), export_format='GLB', export_yup=True,
                          export_animations=False, export_image_format='AUTO', export_texcoords=True,
                          export_tangents=False, export_skins=True, export_materials='EXPORT')

if '--render' not in args:
    sys.exit(0)


def point(obj, target):
    obj.rotation_euler = (Vector(target)-obj.location).to_track_quat('-Z', 'Y').to_euler()


def light(xyz, energy, color, size):
    bpy.ops.object.light_add(type='AREA', location=xyz)
    ob = bpy.context.object
    ob.data.energy, ob.data.color, ob.data.size = energy, color, size
    point(ob, (0, 0, .62))


rig.location.z = .18
rig.rotation_euler.z = -.37
bpy.ops.object.camera_add(location=(0, -4.4, 1.66))
cam = scene.camera = bpy.context.object
cam.data.type = 'ORTHO'
cam.data.ortho_scale = 1.55
point(cam, (0, 0, .566))
scene.render.engine = 'CYCLES'
scene.cycles.samples = 16
scene.render.resolution_x = scene.render.resolution_y = 640
scene.render.resolution_percentage = 100
scene.render.film_transparent = True
scene.world = bpy.data.worlds.new('Studio')
scene.world.color = (.23, .32, .36)
scene.view_settings.view_transform = 'AgX'
scene.view_settings.look = 'AgX - Medium High Contrast'
light((-1.4, -1.6, 2.4), 108, (.94, .98, 1), 2)
light((1.6, -.65, 1.85), 50, (.55, .81, 1), 1.2)
light((.34, .82, 1.6), 82, (.13, 1, .53), 1.25)
light((.05, -.2, .12), 2.4, (.1, 1, .55), .41)
scene.render.filepath = str(assets/'relay.png')
bpy.ops.render.render(write_still=True)

# Closer portrait for the Dock, Start menu and app switcher.
for name in ['Dock', 'Rotor', 'Bezel']:
    bpy.data.objects[name].hide_render = True
point(cam, (0, 0, .799))
cam.data.ortho_scale = 1.14
scene.render.resolution_x = scene.render.resolution_y = 1024
bpy.ops.mesh.primitive_cube_add(size=1, location=(0, .9, .634))
tile = bpy.context.object
tile.scale = (1, 1, .12)
tile.rotation_euler = cam.rotation_euler
tile.data.materials.append(material('Tile', (.007, .06, .062), .32, .29))
mod = tile.modifiers.new('Rounded corners', 'BEVEL')
mod.width, mod.segments = .218, 16
scene.render.filepath = str(Path(__file__).resolve().parent/'icon.png')
bpy.ops.render.render(write_still=True)
