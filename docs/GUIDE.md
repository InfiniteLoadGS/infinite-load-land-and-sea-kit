# Infinite Load Land and Sea Kit: the guide

How every part works, how to use it in your own project, and what it cannot do. For a quick start, see the [README](../README.md).

An endless procedural landscape standing in a Tessendorf FFT ocean. Everything is generated and drawn on the GPU with three.js `WebGPURenderer` and TSL (three.js r188). There is no hand-written WGSL and no WebGL fallback.

The terrain and the ocean are one scene, not two layered on top of each other:

- Waves shrink, foam and turn clear over the terrain's own seabed, at any distance.
- Every seed is shifted so that a natural harbour lands under the boat, with mountains behind it.
- Land, trees, boat and water fade into the same haze and share one sun (or moon).
- The boat runs aground on beaches, and crates wash up.
- Hills and trees show in the planar reflections, and caustics play on the terrain's seabed.

## Running it

Plain ES modules with an import map, so there is no build step. Browsers will not load modules from `file://`, so you need a local web server:

```bash
cd infinite-load-land-and-sea-kit
python3 -m http.server 8080      # or: npx serve .
# open http://localhost:8080
```

three.js loads from jsDelivr. To run offline, `npm install three@0.188.0` and point the import map in `index.html` at `./node_modules/three/...`.

**Browsers:** Chrome or Edge 113+, Brave, Safari 26+, Firefox 141+ on Windows. Without WebGPU the page shows a clear message and stops.

**Address bar options:** `?terrain=Alpine&seed=12&quality=medium`. Landscapes: Coastal, Alpine, Desert, Islands, Rolling Hills, Mountains. Quality: `low`, `medium` (default on touch screens), `high` (default elsewhere).

| Key | |
|---|---|
| drag / scroll | orbit and zoom |
| **F** | fly: W A S D, Q/E down/up, Shift faster, wheel sets the pace |
| **G** | walk: W A S D, Shift run, Space jump, drag to look, wheel for distance. The character swims when it gets deep |
| **B** | drive the boat |

## Tweaking

Open **Terrain** in the panel.

- **Landscape, Seed, New random land** rebuild the world.
- **Shape** and **Erosion** sliders rebuild when you let go. Start with *Mountain height*, *Mountain spacing*, *Land ↔ sea* and *River erosion*.
- **Biome** and **Surface** are live: snow line, tree line, forest, moisture, rock slope, desert, colours.
- **Weather** has six presets and one *Storm* slider that drives everything. **Clouds & air** has cloud quality, cover, wind, haze, mist and sun shafts. **Time of day** has the clock.
- The address bar takes `?terrain=Alpine&weather=Snow&time=7&clouds=flat&quality=medium&seed=12`.
- **Mesh & debug** shows the detail levels, rivers, slopes, material weights, forest map and wireframe.

To add a landscape, copy an entry in `src/terrain/presets.js`; it is plain data with comments.

## Sky, clouds and weather

Everything is in `src/sky/`, and works without the rest of this project: [`examples/sky.html`](../examples/sky.html) is a complete separate page, and its five numbered steps are all an existing scene needs.

```js
const sky = new Sky( renderer, scene, { sun: directionalLight, quality: 'high', ground } );   // before the materials it lights
scene.fogNode = sky.haze.fogNode;                                  // aerial perspective
pipeline.outputNode = vec4( sky.composite( pass( scene, camera ) ), 1 );   // clouds, mist, sun shafts
sky.setSun( elevation, azimuth, hour );                            // degrees
sky.weather.set( 'Rain' );  sky.weather.setStorm( 0.8 );           // presets, or one number from clear to thunder
sky.update( camera, dt );                                          // every frame, before rendering
```

| File | What it does |
| --- | --- |
| `sky.js` | Joins it all, and decides the light: sun by day, moon by night |
| `atmosphere.js` | Rayleigh, Mie and ozone scattering in three small tables (Hillaire 2020). A pixel of sky is one texture read |
| `clouds.js`, `noise3d.js` | One density function used for volumetric clouds, flat clouds, high wisps and the cloud shadow map |
| `weather.js` | The state behind it: presets, the storm slider, and what the ground remembers |
| `air.js` | Mist and sun shafts |
| `precipitation.js` | Rain, snow, splashes, lightning, thunder |
| `haze.js`, `stars.js`, `ui.js` | Distance haze, stars and moon, controls |

**Cloud shadows.** Each frame the cloud density is added up along the sun's direction into a map 14 km wide. `Sky` multiplies the directional light by it through `light.colorNode`, so everything that light touches gets moving shade and no material needs changing. If a material does its own lighting, multiply by `sky.clouds.shadowAt( worldPosition )`.

**Weather on the ground.** `sky.weather.ground` holds five uniforms from 0 to 1: `wetness`, `puddles`, `flood`, `snow` and `rain`. They build up while it rains or snows, and fade at a rate that depends on the sun. Here `connectWeather()` hands them to the terrain: soil darkens, rock shines, hollows fill and show rings, rivers rise up to 38 cm and turn muddy, leaves gloss over, and snow settles on flat ground first, then on branches and boulders, then melts and leaves the ground wet. For your own shader, see step 3 in the example.

**One storm value.** `setStorm( 0..1 )` blends through Clear, Partly cloudy, Overcast, Rain and Stormy. Cloud, light, haze, mist, wind, rain and lightning follow directly. On the CPU, `sky.wind` moves the trees and, through `state.weatherToSea()`, the waves. Moving a wave slider or picking a sea state turns that link off.

**Your land.** `ground` is optional: TSL functions `height`, `mist`, `sun`, `canopy` and `surface` of world xz. With `height`, mist follows the land and rain stops at it. With `canopy`, rain and snow stop under trees, apart from a few drips.

**Cost.** Volumetric clouds are the expensive part. They are marched for one pixel in 16, a different quarter of a half-resolution picture each frame, and the rest is carried over from earlier frames. Turning the camera quickly shows slightly softer clouds for a few frames. If you need time back, in this order: *Cloud quality* to Flat, *Mist* and *Sun shafts* to 0, *Falling rain & snow* off. Phones, tablets and Low quality start with flat clouds.

**Limits.** Volumetric clouds are not in the water's reflections, which use the flat version of the same clouds. Lightning flashes are off for people whose system asks for reduced motion. Rain falls through boulders and the boat. Weather changes do not move the biome's own snow line.

## Paths, trails and dirt roads

When the land is built, a small network of paths is worked out once: from the harbour to the lighthouse, a river, the best climb nearby, another beach, a meadow and lookouts. It lives in `src/trails/`.

| File | What it does |
| --- | --- |
| `places.js` | Finds places worth walking to |
| `routes.js` | Finds the routes. Plain JavaScript, no graphics |
| `trails.js` | Levels them, stores them in a map, cuts them into the land, and answers "how far is the path?" |
| `structures.js`, `builder.js` | Bridges, stepping stones, jetty, signposts, fences, markers, cairns, steps, and their collision |
| `ui.js` | Controls (*Terrain → Paths & trails*) |

**Routes.** Every step has a price: its length, times how steep it is, plus tolls for side slopes and water. Past a comfortable grade the price climbs so fast that crossing a hillside is cheaper than going straight up it, and zigzags appear by themselves. Existing paths are cheap to walk on, so new ones join them and branch off late. A route that still ends up too steep or too roundabout is dropped.

**The surface** is drawn in the ground shader, from a map that stores the vector to the nearest path every two metres. That gives edges sharp to a few centimetres. Earth is packed in the middle, thins out through broken edges, and has a grassy strip between the wheels of a road. In rain it turns to mud and the ruts fill first. Thin snow is trodden off, deep snow covers it.

**Cut and fill.** While tiles are made, the ground is held between two planes that rise and fall away from the path's edge. What sticks out is cut, what is missing is filled. That levels a road across a hillside and leaves a bank above and below. Close to a river, the river wins.

**Crossings.** Streams up to about 4 m wide get stepping stones, wider ones a wooden bridge with handrails. The terrain has one height per point, so bridges are separate objects. `structures.walk` tells a character about them: the deck when you are on it, the river when you are under it.

**Styles.** *Forest trail*, *Coastal path* and *Hillside dirt road* (a road for the first two routes, footpaths for the rest). *Match the land* picks one.

**In your own project.** [`examples/heightmap-trails.html`](../examples/heightmap-trails.html) is a complete separate page with a plain heightmap and a stream. In short:

```js
const trails = new Trails( renderer, { size: 1500 } );                   // before your ground material
await trails.build( { center, grid, points, places, style: 'Forest trail', seed } );
trails.field( xz )                  // TSL: vec4( vector to the middle, distance, half width ), for the ground shader
trails.clear( xz, 1, 3 )            // TSL: 0 on the path, 1 from three metres outside it, for trees and rocks
trails.grass( xz )                  // TSL: the same for grass, with the strip
trails.carve( xz, height )          // TSL: cut and fill, where your terrain makes its heights
trails.carveCPU( x, z, height )     // the same in JavaScript, for baking a heightmap once
const structures = new Structures( scene, { weather } );   structures.build( trails );
character.solids = new SolidGroup( yourLand, structures.walk );          // ground( x, z, fromY ) and resolve( position )
```

**Limits.** Paths exist within about 1.8 km of the middle of the home coast. Paved roads and vehicles are not included. Fence rails do not stop you, only the posts and bridge handrails do. Small islands and very steep coasts may get only one or two paths. A flooded river can wash over stepping stones.

## Rocks and debris

`src/debris/` scatters everything loose: boulders, slabs, logs and stumps far out; stones, driftwood and branches to about 150 m; pebbles, gravel, twigs, bark litter and shells close up, fading out by 26 to 56 m depending on quality.

**Where things go.** `rules.js` holds the whole design as data. Terrain turns into habitats (cliff foot, steep slope, stream, tide line, rocky shore, forest, sediment flat, open ground), and every kind of object has a weight for each. The river and sediment habitats come straight from the erosion simulation. To change what grows where, change a number there.

**Clusters.** Boulders and logs are placed first. Smaller layers then feel how close they are to one: boulders gather broken stone, logs gather branches and bark. The ground shader piles soil and scree against them and darkens the contact, and grass stops at their edge.

**Landscapes.** Alpine, Desert, Coastal, Forest and River change the mix and the look (moss, lichen, blown sand, bleached wood). *Match the land* follows the terrain preset. Panel: **Terrain → Rocks & debris**.

**Solid objects.** Boulders, logs, stumps and tree trunks block the character. Low ones are stepped onto, higher ones can be jumped onto, and each carries a small height map of its real shape to stand on.

```js
const c = debris.colliders;
c.resolve( feet, 0.24 );              // after moving: push a position out of anything solid
y = c.ground( x, z, feet.y );         // land, or the top of the rock you are on
debris.update( camera, feet );        // every frame; collisions follow the second position
debris.setExclusions( [ { x, z, r } ] );   // keep up to eight circles clear
```

One system follows one position. For several animals, make each a `Colliders` of its own, or pass the player's.

**On your own heightmap.** [`examples/heightmap-debris.html`](../examples/heightmap-debris.html) is a complete, separate page. In short:

```js
const ground = heightmapGround( { texture, data, size, flow, sediment, forest, mask } );   // only texture, data and size are required
const debris = new Debris( renderer, ground, await loadDebrisAssets(), { quality: 'medium' } );
scene.add( debris.group );
```

**CPU fallback.** `?placement=cpu` (or `cpu: true`) runs the same rules in JavaScript at shorter range. It is a fallback for compute trouble, not for browsers without WebGPU, which cannot run this renderer anyway. It reads coarser terrain data, so most big objects match the GPU's, not all.

**Budget.** The assets are 2.8 MB. Cost grows with the *square* of the close-up fade distance, so measure the frame rate, then raise density first and distance last. The panel shows how many pieces are drawn.

## The character

`src/scene/character.js` is the controller. The grey figure in `assets/placeholder.json` is only a placeholder: one watertight skinned mesh (13,122 vertices, 13 bones). All movement is computed, not stored: feet are placed on the real ground with two-bone IK, so they stay planted on slopes. Speeds and size are the constants at the top of the file.

**Using your own character.** There are two ways.

1. *Your own controller.* You do not need this one. Ask `structures.walk` and `debris.colliders` what is underfoot, as `SolidGroup` in `src/trails/structures.js` does, and use `terrain.riverDepth( x, z )` for wading.
2. *Your own mesh in this controller.* Pass it in:

```js
const character = await Character.load( scene, terrain, probes, { model: './assets/hero.json', material: myNodeMaterial } );
```

The JSON holds plain arrays: `position` (millimetres in model space, Y up, facing +Z), `normal` (× 127), `index`, `skinIndex`, `skinWeight` (four per vertex, adding up to 255) and `bones` (`name`, `parent` index or −1, `head` position in centimetres). Bone names: `hips`, `chest`, `head`, then `armL`, `foreL`, `legL`, `shinL`, `footL` and the same with `R`. Optional: `earL`, `earR`, `tail`. The leg lengths are written into the top of `character.js` (18 cm and 16 cm at a scale of 0.0125), so change them, and the ankle height in `_animate`, if your legs differ.

## Using the terrain in your own project

```js
import { Terrain } from './src/terrain/terrain.js';
import { TERRAIN_PRESETS } from './src/terrain/presets.js';

const terrain = new Terrain( renderer, { quality: 'high' } );
await terrain.load();
await terrain.generate( TERRAIN_PRESETS.Mountains, { camera: camera.position } );
scene.add( terrain.createMesh() );
terrain.setSun( sunDirection );

terrain.update( camera, dt );          // every frame
terrain.height( x, z );                // ground height, synchronous, on the CPU
terrain.normal( x, z );
terrain.queries.raycast( origin, dir );
terrain.seabedNode( xz );              // ground height inside your own TSL shaders
```

## How the terrain works

| File (`src/terrain/`) | What it does |
|---|---|
| `noise.js` | Simplex, fBm, ridged multifractal and slope-following gullies, filtered to each tile's resolution |
| `height.js` | Continents, coast, cliffs, hills, mountains, mesas, rock detail |
| `erosion.js` | River and rockfall simulation of the home region |
| `clipmap.js` | Streams heights, slopes, masks, sun shadow and sky visibility around the camera |
| `lod.js` | The mesh: CDLOD with geomorphing |
| `material.js`, `textures.js` | Eight photo materials, triplanar, height-blended |
| `vegetation.js` | GPU-placed trees, ferns, bushes and grass |
| `river.js` | Flowing water in the river channels |
| `queries.js` | Height, normal and ray queries for the CPU |
| `bridge.js` | Everything that joins terrain and ocean |
| `presets.js`, `ui.js`, `terrain.js` | Data, controls, and the class that owns it all |

**Heights.** Warped low-frequency noise decides land or sea, and becomes shelf, beach and coastal plain. Ridged multifractal noise adds mountains inland. Each octave fades to its average before it gets finer than a tile can hold, so coarse tiles are filtered versions of fine ones.

**Erosion, two kinds.** An 8 km region around the harbour is really simulated: land rises, rain drains downhill, rivers cut at `K·A^0.45·slope` (the stream-power law), sediment settles on flats, and slopes steeper than the talus angle slide. It runs coarse to fine, from 32 m to 4 m cells, and grows branching valleys. Its result is stored as a height *change* that fades out at the region's edge. Everywhere else, and for the small gullies inside it, stateless noise carves channels that follow the local slope.

**Streaming.** Ten nested 1024² windows hold 25 cm to 128 m texels. They wrap around, so moving the camera only generates newly exposed pages, a few per frame, coarse first. If you outrun it, the ground gets coarser for a moment instead of showing holes.

**Mesh.** A quadtree picks tiles whose triangles stay about the same size on screen, out to 40 km, in one instanced draw. Before a tile hands over to a coarser one its vertices slide into the coarser shape, so levels meet without cracks or popping.

**Light.** Each clipmap page ray-marches towards the sun for soft mountain shadows and measures how much sky it sees for ambient occlusion. Moving the sun relights pages over the next few frames. A normal shadow map around the camera adds boat, tree and boulder shadows.

**Materials.** Slope, height, curvature, moisture and river flow set the weights of sand, grass, soil, rock, banded rock, scree, snow and pebbles. The three strongest are sampled, triplanar only where the ground is steep, at two scales chosen by distance so tiling never shows. Photo height maps decide which layer pokes through. Textures are normalised to their average, so presets can recolour them.

**Trees.** Scanned models with millions of triangles were baked offline into three levels. Close up (about 45 m on High), a tree is real wood, with its limbs rebuilt as clean tubes along their own skeletons and photographed bark, plus a few hundred small bent cards that each show the actual leaves of that spot: 4,100 triangles for the fir, 6,300 for the broadleaf. Then 14 cards: eight sectors around the trunk and six slices through the crown. Beyond a few hundred metres, a single billboard; beyond that the ground shader paints the canopy. Levels cross-fade. A compute pass places and culls everything each frame.

**Ferns and bushes.** Two ferns grow in moist forest shade, a leafy bush along the edge of the wood and in damp hollows, and a dry shrub on open, thin soil and in the desert. They grow in patches and stay off boulders, rubble, beaches, snow and water.

**Rivers.** After erosion, the centreline of every stream is traced through the drainage map. Cells nearby learn how much water it carries, where its nearest point is, and how high its water stands. The tile generator cuts a channel from that, 2 to 17 m wide, and stores the water depth. `river.js` lifts the terrain's own tiles by that depth, so the surface meets the banks exactly. Ripples travel downstream, faster where it is steeper, and break into white water on rapids and around boulders. The character wades in the shallows and swims where it is deep. `terrain.riverDepth( x, z )` gives the depth on the CPU.

## Performance

The design targets 60 fps on a mid-range desktop graphics card. It has not been benchmarked across different hardware, so please check it on yours. If it is slow, try in this order:

1. `?quality=medium`, then `low`.
2. Turn off **Planar reflections** (Water panel): it draws the land a second time.
3. Lower **Close-up trees up to**, **Fern & bush density** and **Tree density** (Plants).
4. Lower **Triangle density** (Mesh & debug).
5. Lower the pixel ratio cap in `main.js` (1.5).

`high` uses very roughly 600 MB of GPU memory, `medium` about 250 MB.

## Known limits

- It is a heightfield: no caves or overhangs.
- Rivers flow only inside the eroded home region (8 km around the harbour), and are drawn up to about 900 m away. Beyond that you see stony beds. Small brooks fade out sooner. The boat ignores rivers, and loose objects do not drift in them. Land below sea level inland fills with the ocean.
- Only the 8 km home region has simulated erosion. Changing a shape slider rebuilds that region around the harbour, not around the camera.
- Medium stones, branches and ground cover have no collision; you walk over them. The camera, boat and floating crates ignore rocks.

## Changes to the original ocean

Kept small. `sampling.js`: one line, so the seabed can come from the terrain. `underwater.js`: the sun's brightness is clamped, because a high sun overflowed and turned black. `material.js`: one term, so the sun does not glitter on water in a mountain's shadow. `main.js` and `ui.js` join the two. The old island is no longer built, but its code is still in `environment.js`.

## The ocean's physics, briefly

**Spectrum.** The sea is a sum of sine waves with random phases. The directional spectrum S(kx, kz) says how much energy each wavevector carries. It is built as S(ω)·(dω/dk)/k·D(ω, θ): JONSWAP for S(ω) (Hasselmann et al. 1973, fetch-limited, with α and ωₚ from wind speed and fetch), the dispersion relation for ω(k), and Donelan-Banner sech² spreading for D. Each Fourier amplitude is a complex Gaussian with variance S·Δk²/2. This makes the variance of the height field equal ∫S dk, so wave heights come out in real metres. The demo checks this: the GPU height field's measured Hₛ matches the spectrum's prediction to within sampling noise (2.07 m measured against 2.16 m predicted for 9 m/s wind and 120 km fetch).

**Dispersion.** In deep water ω² = gk. The optional capillary term adds (σ/ρ)k³, which only matters for the centimetre ripples in the smallest cascade.

**Time evolution and Hermitian symmetry.** h(k,t) = h₀(k)e^(−iωt) + conj(h₀(−k))e^(iωt). The first term travels with the wind and the second against it. Their sum satisfies h(−k) = conj(h(k)), so the inverse FFT is real. The Nyquist row and column are zeroed because they have no −k partner. A test confirms that crests move downwind at the phase speed of the spectral peak.

**Choppy waves.** Horizontal displacement D = i(k/|k|)h pulls points towards crests (x = x₀ + λD), sharpening them the way real waves are (Tessendorf 2001 §4.4). Normals account for this: n ∝ (−∂h/∂x / (1+∂Dx/∂x), 1, −∂h/∂z / (1+∂Dz/∂z)).

**Packing.** Eight real fields are needed: height, Dx, Dz, two slopes and three displacement derivatives. If A and B are both Hermitian, IFFT(A + iB) = a + ib, so the eight fields fit into four complex transforms.

**Cascades.** There are four patches: 433 m, 71 m, 17.3 m and 4.1 m, each 256². Their sizes are deliberately not integer multiples, so the tiles never line up. Each wavenumber belongs to exactly one cascade (band limits at 6 fundamental wavelengths of the next one), so no energy is counted twice.

**FFT.** Stockham's autosort formulation (Govindaraju et al. 2008) needs no bit-reversal pass. Each workgroup loads a row into shared memory, runs all log₂N stages with barriers between them, and writes the row back. The GPU result matches a CPU reference FFT to about 0.001 m.

**Foam.** The Jacobian J = (1+∂Dx/∂x)(1+∂Dz/∂z) − (∂Dx/∂z)² measures how much the choppy surface is squeezed. J < 1 at crests, and J < 0 where the surface folds over (breaking). It is computed from all cascades together, because each cascade alone holds only part of the slope. Measured over 1 km² around the camera, the fraction of the surface with J < 0.6 is 0 for Calm, about 0.04 % for Breeze, about 0.5 % for Moderate and about 1.4 % for Storm. That is the right trend: whitecap cover rises steeply with wind. A 1024² world-space foam field follows the camera. Each frame it advects last frame's foam downwind by surface drift (about 3 % of wind speed), decays it, and adds fresh foam where J is low, so crests leave trails. Beyond 160 m the shader uses instantaneous crest foam computed the same way.

**Shading.**
- Exact unpolarised Fresnel for air/water (IOR 1.333). Seen from below, total internal reflection beyond 48.6° produces Snell's window with no special casing.
- Beer-Lambert absorption per channel (red is absorbed about ten times faster than blue) along the *refracted* path. That path is much steeper than the view ray at grazing angles, which is what lets shallow water look clear from a distance.
- In-scattering lit by sky and sun, and subsurface light through high, thin crests seen against the sun.
- GGX sun glints. Roughness grows with distance, standing in for detail too fine to resolve.
- Screen-space refraction, faded near the camera and in very shallow water, and rejected when the offset sample lands in front of the surface.
- Planar reflections of objects (an oblique-clipped mirror camera that skips the sky layer) over a PMREM of the sky. They fade out on steep slopes, where a flat mirror would be wrong.
- Shoreline foam bands from the bathymetry height map, and contact foam wherever the water meets geometry.

**Buoyancy.** Each floating object has a few probe points. A compute pass finds the surface height above each probe. It inverts the horizontal displacement by fixed-point iteration, x₀ ← x − D(x₀), and reads the results back asynchronously, never stalling the frame. Each probe's submerged fraction gives an Archimedes force at that point, so objects pitch and roll. Heave damping is sized for a damping ratio of about 0.35, standing in for the energy a real floating body loses by making waves. Drag relative to the water's orbital velocity makes things drift and circle.

**Underwater.** The post pass checks, for each pixel, whether the near plane is below the wave surface there. If it is, the pixel gets per-channel attenuation and in-scattering along the view ray. A thin dark line marks the waterline where the camera cuts the surface.

**Boat and water together.** The water shader cuts the sea out of the hull below the deck, so waves never wash through the boat. It also adds the water the boat pushes around: a bow wave, a trough along the hull, and a Kelvin wake whose arms trail at ±19.5° with transverse waves of wavelength 2πU²/g inside the wedge. These change both the surface geometry and its normals, and the steepest crests turn white. A landing counts as a slam only if the bow was out of the water and goes back in at more than about 1.5 m/s of smoothed closing speed, so it fires once per landing. It pushes back on the bow with the square of the closing speed, throws a sheet of spray from under both sides, and paints foam. Boat foam has its own channel in the foam field: it is painted as continuous strokes, lasts longer than whitecaps, and opens into a lace pattern instead of fading. Probe heights are extrapolated to the current moment from the last two readbacks, so a fast boat stays in step with the waves on screen.

**The speedboat model.** A Meshy image-to-3D model (its licence is in [CREDITS.md](../CREDITS.md)) (1.1M triangles, 51 MB), cleaned up so it doesn't look melted:
- welded, then mirrored across the centreline, so the two sides match;
- low-pass smoothed (Taubin, which smooths without shrinking) to remove lumps;
- shaded with normals from a more heavily smoothed copy, split at creases over 55°, so panels read as smooth surfaces with crisp edges;
- cut to 70k triangles (meshoptimizer, keeping the UV seams intact);
- the colour texture flattened and snapped to the boat's palette, so the navy and white edges are clean instead of smudged; the baked normal map is dropped;
- turned bow-first along +x, scaled to 5.4 m, keel at y = −0.5.

It ends up 3.6 MB. If it fails to load, the demo uses the simple built-in boat.

## Ocean simplifications

- **Caustics** on the seabed are animated Worley noise, faded with depth and sun height, not light actually refracted through the simulated surface.
- **Shallow water** shrinks waves smoothly between 10 m and 1.5 m depth so they do not pass through the island. This is an artistic stand-in for shoaling, not depth-dependent dispersion. The simulation itself is deep-water everywhere.
- **Foam advection** uses a uniform wind drift. There are no currents.
- **Reflections** are planar plus environment map. There is no general screen-space reflection, so waves do not reflect each other.
- **Buoyancy** data is one or two frames old, which is invisible at wave timescales.

## How it was tested

In headless Chrome with WebGPU on a software GPU (SwiftShader): renders of the landscapes from sea, air, valley and beach; sunset, dusk and night; underwater; CPU height queries against the GPU buffer (exact at grid points); no invalid heights; flying across the map while it streams; rivers at eye level and from above; every weather preset, dawn, sunset, moonlight, lightning, both cloud modes, and the ground wetting, drying, snowing over and melting; the character wading; camera collision; running the boat aground; and rebuilding live. Paths: networks checked in Coastal, Rolling Hills, Alpine, Desert, Islands and Mountains; High quality in Alpine; changing the style and rebuilding while running; ruts, puddles and snow on a dirt road; and the character walking over stepping stones, a bridge and the jetty without getting wet. Speed and touch controls were not measured this way. `test/shape.html` draws a relief map of every landscape before and after erosion. `test/fft_test.html` checks the FFT and `test/sound_test.html` the boat's engine sound.

## References

- J. Tessendorf, *Simulating Ocean Water*, SIGGRAPH course notes, 2001.
- K. Hasselmann et al., *Measurements of wind-wave growth and swell decay during the Joint North Sea Wave Project (JONSWAP)*, 1973.
- M. A. Donelan, J. Hamilton, W. H. Hui, *Directional spectra of wind-generated waves*, Phil. Trans. R. Soc. A, 1985.
- H. Mitsuyasu et al., *Observations of the directional spectrum of ocean waves using a cloverleaf buoy*, J. Phys. Oceanogr., 1975 (cos-2s spreading).
- N. K. Govindaraju et al., *High Performance Discrete Fourier Transforms on Graphics Processors*, SC 2008 (Stockham formulation).
- J. Dupuy, E. Bruneton, *Real-time Animation and Rendering of Ocean Whitecaps*, SIGGRAPH Asia 2012 (Jacobian foam).
- C. J. Horvath, *Empirical Directional Wave Spectra for Computer Graphics*, DigiPro 2015.
- F.-J. Flügge, *Realtime GPGPU FFT Ocean Water Simulation*, 2017 (packing and cascades).
- E. Lengyel, *Oblique View Frustum Depth Projection and Clipping*, 2005 (planar reflection clipping).
- S. Hillaire, *A Scalable and Production Ready Sky and Atmosphere Rendering Technique*, EGSR 2020.
- A. Schneider, *The Real-time Volumetric Cloudscapes of Horizon: Zero Dawn*, SIGGRAPH 2015.
- M. Wrenninge et al., *Oz: The Great and Volumetric*, SIGGRAPH 2013 (multiple scattering octaves).
- E. Bruneton, F. Neyret, *Precomputed Atmospheric Scattering*, EGSR 2008.
- three.js `PMREMGenerator`.
- F. Strugar, *Continuous Distance-Dependent Level of Detail for Rendering Heightmaps*, 2010.
- F. Losasso, H. Hoppe, *Geometry Clipmaps*, SIGGRAPH 2004.
- F. K. Musgrave et al., *The Synthesis and Rendering of Eroded Fractal Terrains*, SIGGRAPH 1989.
- P. Davy, D. Lague, *Fluvial erosion/transport equation of landscape evolution models revisited*, J. Geophys. Res., 2009.
- X. Yuan et al., *A new efficient method to solve the stream power law model taking into account sediment deposition*, J. Geophys. Res., 2019.
