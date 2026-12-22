# Infinite Load Land and Sea Kit

Endless landscapes standing in a real ocean, in the browser. Free, for three.js and WebGPU.

![A generated coast seen from the water, with the drivable speedboat in front](docs/images/coast.jpg)

**[Try it in your browser](https://infiniteloadgs.github.io/infinite-load-land-and-sea-kit/)** · [Guide](docs/GUIDE.md) · [Credits and licences](CREDITS.md)

Everything you see is generated from a seed and drawn on the GPU. The land and the sea are one scene: waves shrink and foam over the terrain's own seabed, boats run aground, rivers reach the coast, and one storm slider changes the sky, the waves and the mud.

## What is in it

- **Terrain:** mountains, cliffs, mesas and beaches with simulated river erosion, streamed without end. Six landscapes: Coastal, Alpine, Desert, Islands, Rolling Hills and Mountains.
- **Ocean:** FFT waves, foam, wakes, floating objects, a view from underwater, and a boat to drive.
- **Sky and weather:** volumetric clouds that shade the hills, rain, snow, mist, lightning, day and night. Ground gets wet, muddy or snowed over.
- **Rivers:** flowing water you can wade or swim in.
- **Plants and debris:** trees, ferns, grass, boulders, logs and pebbles, placed by rules you can read and change.
- **Paths:** trails and dirt roads that find their own way, with zigzags, bridges, stepping stones and signposts.
- **A character to walk around as.** It is a plain placeholder. Bring your own hero.

| | |
|---|---|
| ![Walking a trail as the placeholder character](docs/images/trail.jpg) | ![A wooden bridge over a river in the forest](docs/images/bridge.jpg) |
| ![The speedboat in a rainstorm](docs/images/storm.jpg) | ![A dirt road beside red desert cliffs](docs/images/desert.jpg) |

## Run it

**Windows:** double-click `Start on Windows.bat`. It opens the demo in your browser, and needs [Node.js](https://nodejs.org) or Python installed. Close its window to stop.

**Anything else:** there is no build step, but browsers do not load modules straight from disk, so you need a small local server:

```bash
cd infinite-load-land-and-sea-kit
python3 -m http.server 8080      # or: npx serve .
```

Then open `http://localhost:8080`.

You need a browser with WebGPU: Chrome or Edge 113+, Brave, Safari 26+, or Firefox 141+ on Windows. There is no WebGL fallback. A desktop graphics card is recommended. Start on Medium if you are not sure.

**Keys:** drag to orbit, **F** fly, **G** walk (W A S D, Shift, Space), **B** boat.

## Use it in your game

Take all of it, or only the part you need.

| You want | Look at |
|---|---|
| The whole world | [`src/main.js`](src/main.js), which joins everything |
| Terrain | [Using the terrain in your own project](docs/GUIDE.md#using-the-terrain-in-your-own-project) |
| Sky, clouds and weather | [`examples/sky.html`](examples/sky.html), a complete page on its own |
| Rocks and debris on your own heightmap | [`examples/heightmap-debris.html`](examples/heightmap-debris.html) |
| Paths and bridges on your own heightmap | [`examples/heightmap-trails.html`](examples/heightmap-trails.html) |
| Your own character | [The character](docs/GUIDE.md#the-character) |

```js
import { Terrain } from './src/terrain/terrain.js';
import { TERRAIN_PRESETS } from './src/terrain/presets.js';

const terrain = new Terrain( renderer, { quality: 'medium' } );
await terrain.load();
await terrain.generate( TERRAIN_PRESETS.Coastal, { camera: camera.position } );
scene.add( terrain.createMesh() );

terrain.update( camera, dt );     // every frame
terrain.height( x, z );           // ground height for your game code
```

It is pinned to three.js r188 (`0.188.0`). WebGPU and TSL still change between releases, so test before you upgrade.

## Good to know

- No caves or overhangs: the ground has one height per point.
- River erosion and flowing rivers exist within 8 km around the harbour, and paths within about 1.8 km of it. The land goes on beyond that, less detailed.
- No paved roads or land vehicles.
- High quality uses very roughly 600 MB of graphics memory, Medium about 250 MB. If it runs slowly, see [Performance](docs/GUIDE.md#performance).

## Licence

The code is [MIT](LICENSE): use it in anything, free or paid, and keep the copyright notice with the code. The textures, plants and rocks are CC0. The speedboat model needs a credit. [CREDITS.md](CREDITS.md) has the details.

You do not have to show a credit in your game, but we would love one: *"World built with the Infinite Load Land and Sea Kit."*

## Who made this

[Infinite Load Game Studios](https://infiniteloadstudio.com), a very small studio making odd little browser games. Created by Matthew Burch using Claude AI.

- Show us what you build: [@InfiniteLoadGS on X](https://x.com/InfiniteLoadGS)
- If it saved you a few weekends: [Ko-fi](https://ko-fi.com/Infiniteloadgs)
