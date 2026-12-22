// Everything that stands beside or across a path: bridges, stepping stones, a jetty, signposts, fences, marker posts, cairns and log steps.
//
// Bridges. The land is a heightfield, one height per point, so nothing in it can pass over a river. A bridge is therefore a separate object
// with its own collision: Walkways.ground() reports its deck when you are on it, and the river when you are under it. The path is raised to
// meet both ends of the deck (trails.js), so there is no step.
//
// Things are gathered into chunks of 192 m. Each chunk is one draw call, and is hidden when it is too far away to see.

import * as THREE from 'three/webgpu';
import { Fn, float, vec2, vec3, vec4, attribute, uniform, varying, uv, texture, positionWorld, normalWorld, normalGeometry, abs, max, mix, saturate, smoothstep, select, step, mx_noise_float, fract } from 'three/tsl';
import { Builder } from './builder.js';

const CHUNK = 192;
const rng = ( s ) => { let a = ( s * 2654435761 ) >>> 0; return () => { a = ( a + 0x6d2b79f5 ) >>> 0; let t = Math.imul( a ^ a >>> 15, 1 | a ); t = t + Math.imul( t ^ t >>> 7, 61 | t ) ^ t; return ( ( t ^ t >>> 14 ) >>> 0 ) / 4294967296; }; };
const WOOD = [ [ 0.2, 0.145, 0.095 ], [ 0.235, 0.175, 0.115 ], [ 0.175, 0.13, 0.092 ], [ 0.215, 0.175, 0.13 ] ], STONE = [ 0.23, 0.2, 0.165 ];

// ------------------------------------------------------------ material

/** weather: { wetness, snow } uniforms (sky/weather.js) or null. light( xz ): vec2( sun, sky ) of the land, or null. */
export function structureMaterial( lettering, { weather = null, light = null } = {} ) {

	const m = new THREE.MeshStandardNodeMaterial( { metalness: 0 } ), kind = varying( attribute( 'kind', 'vec2' ), 'vKind' ), tint = varying( attribute( 'tint', 'vec3' ), 'vTint' );
	const wet = weather?.wetness ?? float( 0 ), snow = weather?.snow ?? float( 0 );
	const stone = step( 0.9, kind.x ).mul( step( kind.x, 1.1 ) ), paint = step( 1.9, kind.x ).mul( step( kind.x, 2.1 ) ), text = step( 2.9, kind.x ), end = step( 0.3, kind.x ).mul( step( kind.x, 0.5 ) );
	const P = positionWorld, up = normalWorld.y;
	const white = smoothstep( 0.05, 0.4, snow.mul( 1.2 ).sub( smoothstep( 0.9, 0.3, up ) ).add( mx_noise_float( P.mul( 5 ) ).mul( 0.12 ) ) ).mul( smoothstep( 0, 0.12, snow ) );
	m.colorNode = Fn( () => {

		const q = uv();
		// grain: long fibres, darker cracks, rings on sawn ends
		const fibre = mx_noise_float( vec3( q.x.mul( 1.6 ), q.y.mul( 55 ), 1 ) ).mul( 0.5 ).add( mx_noise_float( vec3( q.x.mul( 5 ), q.y.mul( 150 ), 2 ) ).mul( 0.3 ) );
		const crack = smoothstep( 0.42, 0.62, mx_noise_float( vec3( q.x.mul( 0.9 ), q.y.mul( 30 ), 4 ) ) ).mul( 0.5 );
		const grain = mix( fibre.mul( 0.32 ).add( 1 ).sub( crack ), float( 0.8 ), end );
		const rough = mx_noise_float( P.mul( 6 ) ).mul( 0.22 ).add( mx_noise_float( P.mul( 23 ) ).mul( 0.16 ) ).add( 1 );
		const c = mix( tint.mul( grain ), tint.mul( rough ), stone ).toVar();
		c.assign( mix( c, tint.mul( mx_noise_float( P.mul( 9 ) ).mul( 0.12 ).add( 0.95 ) ), paint ) );
		const letters = texture( lettering, uv() ).r;
		c.assign( mix( c, mix( vec3( 0.6, 0.48, 0.33 ).mul( mx_noise_float( P.mul( vec3( 7, 60, 7 ) ) ).mul( 0.2 ).add( 1 ) ), vec3( 0.05, 0.045, 0.04 ), letters ), text ) );
		// silvered by sun and rain, green near the ground, muddy at the foot
		c.assign( mix( c, vec3( dot3( c ) ).mul( vec3( 1.04, 1.02, 0.98 ) ), float( 0.35 ).mul( stone.oneMinus() ).mul( text.oneMinus() ).mul( paint.oneMinus() ) ) );
		const moss = smoothstep( 0.1, 0.5, mx_noise_float( P.mul( 3.2 ) ).add( up.mul( 0.25 ) ) ).mul( smoothstep( 1.1, 0.1, kind.y ) ).mul( step( - 1, kind.y ) );
		c.assign( mix( c, vec3( 0.12, 0.15, 0.05 ), moss.mul( 0.55 ).mul( text.oneMinus() ) ) );
		c.mulAssign( mix( float( 0.62 ), float( 1 ), smoothstep( 0, 0.25, max( kind.y, step( kind.y, - 1 ) ) ) ) );
		c.mulAssign( mix( float( 1 ), float( 0.6 ), wet ) );
		return vec4( mix( c, vec3( 0.86, 0.9, 0.96 ), white ), 1 );

	} )();
	m.roughnessNode = mix( mix( float( 0.92 ), float( 0.45 ), wet ), 0.6, white );
	if ( light ) { const l = varying( light( positionWorld.xz ), 'vStrLand' ); m.receivedShadowNode = Fn( ( [ s ] ) => s.mul( l.x ) ); m.aoNode = mix( float( 1 ), l.y, 0.7 ); }
	return m;

}
const dot3 = ( c ) => c.x.mul( 0.3 ).add( c.y.mul( 0.55 ) ).add( c.z.mul( 0.15 ) );

// ------------------------------------------------------------ collision

export class Walkways {

	constructor() { this.decks = []; this.stones = []; this.posts = []; this.step = 0.45; }
	clear() { this.decks = []; this.stones = []; this.posts = []; }

	/** Height of a deck or stone under a point, or −∞. Decks above `fromY` are over your head and do not count. */
	ground( x, z, fromY = Infinity ) {

		let g = - Infinity;
		for ( const d of this.decks ) {

			const dx = x - d.x, dz = z - d.z, s = dx * d.ux + dz * d.uz, t = - dx * d.uz + dz * d.ux;
			if ( s < - 0.15 || s > d.length + 0.15 || Math.abs( t ) > d.half ) continue;
			const y = d.y( Math.min( Math.max( s, 0 ), d.length ) ); if ( y <= fromY + this.step + 0.15 && y > g ) g = y;

		}
		for ( const s of this.stones ) { const e = ( x - s.x ) ** 2 + ( z - s.z ) ** 2; if ( e < s.r * s.r && s.y <= fromY + this.step + 0.1 && s.y > g ) g = s.y; }
		return g;

	}

	/** Keeps a walker on the deck (handrails) and out of posts. */
	resolve( p, radius = 0.24 ) {

		let hit = false;
		for ( const d of this.decks ) if ( d.rails ) {

			const dx = p.x - d.x, dz = p.z - d.z, s = dx * d.ux + dz * d.uz, t = - dx * d.uz + dz * d.ux;
			if ( s < 0.1 || s > d.length - 0.1 || Math.abs( t ) > d.half + radius ) continue;
			const y = d.y( s ); if ( p.y < y - 0.6 || p.y > y + 0.95 ) continue;
			const lim = d.half - 0.1 - radius, side = Math.sign( t ) || 1, at = Math.abs( t );
			const want = at < d.half ? Math.min( at, lim ) : d.half + radius; // inside stays in, outside stays out
			if ( want !== at ) { const m = ( want - at ) * side; p.x -= d.uz * m; p.z += d.ux * m; hit = true; }

		}
		for ( const q of this.posts ) { const dx = p.x - q.x, dz = p.z - q.z, r = q.r + radius, e = dx * dx + dz * dz; if ( e < r * r && p.y < q.y + q.h && p.y > q.y - 1 ) { const l = Math.sqrt( e ) || 1e-3; p.x += dx / l * ( r - l ); p.z += dz / l * ( r - l ); hit = true; } }
		return hit;

	}

}

/** Several sets of solids as one, for a character: { ground, resolve }. The first is the land itself with whatever lies on it. */
export class SolidGroup {

	constructor( ...parts ) { this.parts = parts.filter( Boolean ); }
	ground( x, z, fromY ) { let g = - Infinity; for ( const p of this.parts ) g = Math.max( g, p.ground( x, z, fromY ) ); return g; }
	resolve( p, r ) { let hit = false; for ( const q of this.parts ) hit = q.resolve( p, r ) || hit; return hit; }

}

// ------------------------------------------------------------ building

export class Structures {

	/** bed( x, z ): ground height for the feet of things, after the paths are cut. sea: also builds a jetty at the landing. */
	constructor( scene, { weather = null, light = null } = {} ) {

		this.group = new THREE.Group(); this.group.name = 'Trail structures'; scene.add( this.group );
		this.walk = new Walkways(); this.range = 520; this.chunks = [];
		this.canvas = document.createElement( 'canvas' ); this.canvas.width = 1024; this.canvas.height = 2048;
		this.sheet = new THREE.CanvasTexture( this.canvas ); this.sheet.flipY = false; this.sheet.anisotropy = 8; this.sheet.colorSpace = THREE.NoColorSpace;
		this.material = structureMaterial( this.sheet, { weather, light } );

	}

	build( trails, { seed = 1, treeLine = 600, jetty = null, density = trails.settings.props } = {} ) {

		for ( const c of this.chunks ) { this.group.remove( c.mesh ); c.mesh.geometry.dispose(); }
		this.walk.clear();
		const parts = new Map(), at = ( x, z ) => { const k = Math.floor( x / CHUNK ) + ',' + Math.floor( z / CHUNK ); return parts.get( k ) ?? parts.set( k, new Builder() ).get( k ); };
		this.stats = { bridges: 0, stones: 0, signs: 0, fences: 0, markers: 0, steps: 0, cairns: 0 };
		const R = rng( seed + 11 );
		if ( trails.lines.length ) {

			for ( const c of trails.crossings ) c.kind === 'bridge' ? this._bridge( at( c.A[ 0 ], c.A[ 1 ] ), c, R ) : this._stones( at( c.A[ 0 ], c.A[ 1 ] ), c, trails, R );
			if ( jetty ) this._jetty( at( jetty.x, jetty.z ), jetty, R );
			if ( density > 0 ) { this._signs( at, trails, R ); for ( const L of trails.lines ) this._beside( at, trails, L, R, treeLine, density ); }

		}
		this.chunks = [ ...parts.values() ].filter( ( b ) => ! b.empty ).map( ( b ) => { const g = b.geometry(), mesh = new THREE.Mesh( g, this.material ); mesh.castShadow = mesh.receiveShadow = true; mesh.name = 'Trail structures'; this.group.add( mesh ); return { mesh, c: g.boundingSphere.center, r: g.boundingSphere.radius }; } );

	}

	update( camera ) { const p = camera.position; for ( const c of this.chunks ) c.mesh.visible = p.distanceTo( c.c ) - c.r < this.range; }

	// Two beams, planks across, posts and handrails. A slight arch lets water off and keeps the middle clear of floods.
	_bridge( b, c, R ) {

		const [ ax, az ] = c.A, [ bx, bz ] = c.B, len = Math.hypot( bx - ax, bz - az ), ux = ( bx - ax ) / len, uz = ( bz - az ) / len, over = 0.7, L = len + over * 2, half = Math.max( c.half + 0.25, 0.85 );
		const x0 = ax - ux * over, z0 = az - uz * over, arch = Math.min( len * 0.035, 0.45 ), Y = ( s ) => { const t = Math.min( 1, Math.max( 0, ( s - over ) / len ) ); return c.ya + ( c.yb - c.ya ) * t + arch * 4 * t * ( 1 - t ) + 0.02; };
		this.walk.decks.push( { x: x0, z: z0, ux, uz, length: L, half, y: Y, rails: true } ); this.stats.bridges ++;
		const yaw = Math.atan2( - uz, ux ), m = new THREE.Matrix4(), e = new THREE.Euler(), q = new THREE.Quaternion(), p = new THREE.Vector3(), one = new THREE.Vector3( 1, 1, 1 );
		const put = ( s, t, y, pitch = 0, roll = 0, turn = 0 ) => m.compose( p.set( x0 + ux * s - uz * t, y, z0 + uz * s + ux * t ), q.setFromEuler( e.set( roll, yaw + turn, pitch, 'YZX' ) ), one );
		const wood = () => { const w = WOOD[ Math.floor( R() * 4 ) ], k = 0.85 + R() * 0.3; return w.map( ( x ) => x * k ); };
		const slope = ( s ) => Math.atan2( Y( s + 0.2 ) - Y( s - 0.2 ), 0.4 );
		for ( let s = 0.09; s < L - 0.05; s += 0.2 ) b.box( put( s, ( R() - 0.5 ) * 0.05, Y( s ) - 0.03 + ( R() - 0.5 ) * 0.008, slope( s ), 0, ( R() - 0.5 ) * 0.025 ), [ 0.178, 0.055, half * 2 + ( R() - 0.5 ) * 0.08 ], { tint: wood(), seed: R() * 9 } );
		const spans = Math.max( 2, Math.ceil( L / 1.9 ) ), dark = WOOD[ 2 ].map( ( x ) => x * 0.8 );
		for ( const t of [ - 1, 1 ] ) for ( let k = 0; k < spans; k ++ ) {

			const a = k / spans * L, d = ( k + 1 ) / spans * L, s = ( a + d ) / 2, ya = Y( a ), yb = Y( d ), l = Math.hypot( d - a, yb - ya ), pitch = Math.atan2( yb - ya, d - a );
			b.box( put( s, t * half * 0.62, ( ya + yb ) / 2 - 0.2, pitch ), [ l + 0.04, 0.28, 0.16 ], { tint: dark, seed: k } ); // beam
			b.box( put( s, t * half, ( ya + yb ) / 2 + 0.95, pitch ), [ l + 0.05, 0.07, 0.1 ], { tint: wood(), seed: k + 3 } ); // handrail
			b.box( put( s, t * half, ( ya + yb ) / 2 + 0.5, pitch ), [ l + 0.05, 0.09, 0.035 ], { tint: wood(), seed: k + 5 } ); // knee rail

		}
		for ( const t of [ - 1, 1 ] ) for ( let k = 0; k <= spans; k ++ ) { const s = Math.min( Math.max( k / spans * L, 0.07 ), L - 0.07 ); b.box( put( s, t * half, Y( s ) + 0.33 ), [ 0.1, 1.32, 0.1 ], { tint: wood(), seed: k + 1 } ); }
		// long ones stand on trestles
		const legs = Math.floor( len / 7.5 );
		for ( let k = 1; k <= legs; k ++ ) { const s = over + len * k / ( legs + 1 ), top = Y( s ) - 0.3, h = c.deep + 2.2; for ( const t of [ - 1, 1 ] ) b.pole( put( s, t * half * 0.62, top - h ), 0.11, h, { tint: dark, taper: 0, seed: k } ); b.box( put( s, 0, top - 0.02, 0 ), [ 0.16, 0.18, half * 2 + 0.2 ], { tint: dark, seed: k } ); }
		for ( const s of [ 0, L ] ) for ( const t of [ - 1, 1 ] ) b.stone( put( s, t * half * 0.7, Y( s ) - 0.62 ), [ 0.5, 0.45, 0.42 ], { seed: R() * 9, tint: STONE.map( ( x ) => x * ( 0.85 + R() * 0.3 ) ) } ); // footings

	}

	_stones( b, c, trails, R ) {

		const [ ax, az ] = c.A, [ bx, bz ] = c.B, len = Math.hypot( bx - ax, bz - az ), ux = ( bx - ax ) / len, uz = ( bz - az ) / len, n = Math.max( 2, Math.round( len / 0.86 ) ), m = new THREE.Matrix4();
		this.stats.stones ++;
		for ( let k = 0; k <= n; k ++ ) {

			const s = k / n * len, side = ( k % 2 ? 1 : - 1 ) * 0.13 + ( R() - 0.5 ) * 0.12, x = ax + ux * s - uz * side, z = az + uz * s + ux * side, r = 0.36 + R() * 0.12, y = c.level + 0.26 + ( R() - 0.5 ) * 0.05;
			b.stone( m.makeRotationY( R() * 6.28 ).setPosition( x, y - 0.5, z ), [ r, 0.5, r * ( 0.8 + R() * 0.25 ) ], { seed: R() * 20, tint: STONE.map( ( t ) => t * ( 0.8 + R() * 0.35 ) ) } );
			this.walk.stones.push( { x, y, z, r: r * 0.98 } );

		}

	}

	_jetty( b, j, R ) { // from the landing out to water deep enough for a boat

		const L = j.length, half = 0.95, y = j.y, yaw = Math.atan2( - j.dz, j.dx ), m = new THREE.Matrix4(), e = new THREE.Euler(), q = new THREE.Quaternion(), p = new THREE.Vector3(), one = new THREE.Vector3( 1, 1, 1 );
		const put = ( s, t, h, turn = 0 ) => m.compose( p.set( j.x + j.dx * s - j.dz * t, h, j.z + j.dz * s + j.dx * t ), q.setFromEuler( e.set( 0, yaw + turn, 0 ) ), one );
		const wood = () => { const w = WOOD[ Math.floor( R() * 4 ) ], k = 0.85 + R() * 0.3; return w.map( ( x ) => x * k ); };
		this.walk.decks.push( { x: j.x, z: j.z, ux: j.dx, uz: j.dz, length: L, half, y: () => y, rails: false } );
		for ( let s = 0.1; s < L; s += 0.21 ) b.box( put( s, ( R() - 0.5 ) * 0.06, y - 0.03, ( R() - 0.5 ) * 0.03 ), [ 0.185, 0.055, half * 2 + ( R() - 0.5 ) * 0.1 ], { tint: wood(), seed: R() * 9 } );
		for ( const t of [ - 1, 1 ] ) { for ( let s = 0; s < L; s += 4 ) b.box( put( Math.min( s + 2, L - 0.1 ), t * 0.6, y - 0.16 ), [ Math.min( 4, L - s ), 0.2, 0.14 ], { tint: WOOD[ 2 ], seed: s } ); for ( let s = 1.5; s <= L; s += 3.5 ) { const h = 5.5 + ( s > L - 3.5 ? 0.6 : 0.12 ), at = Math.min( s, L - 0.15 ); b.pole( put( at, t * ( half + 0.02 ), y - 5.5 ), 0.12, h, { tint: WOOD[ 2 ], taper: 0.05, seed: s } ); if ( s > L - 3.5 ) this.walk.posts.push( { x: p.x, z: p.z, y, h: 0.6, r: 0.12 } ); } }

	}

	// Posts with arms where paths meet and at each end. Up to four arms, one per direction, nearest place first.
	_signs( at, trails, R ) {

		const rows = 40, H = 2048 / rows, g = this.canvas.getContext( '2d' ), spots = []; let row = 0;
		g.fillStyle = '#000'; g.fillRect( 0, 0, 1024, 2048 ); g.fillStyle = '#fff'; g.textBaseline = 'middle';
		trails.lines.forEach( ( L, l ) => { if ( L.join ) spots.push( [ L.join.line, L.join.i, 0 ] ); if ( L.end ) spots.push( [ L.end.line, L.end.i, 1 ] ); if ( ! l ) spots.unshift( [ 0, Math.min( 7, L.points.length - 1 ), 0 ] ); if ( L.to >= 0 ) spots.push( [ l, Math.max( 0, L.points.length - 5 ), 2 ] ); } );
		const used = [];
		for ( const [ l, i ] of spots ) {

			const L = trails.lines[ l ], P = L.points[ Math.min( i, L.points.length - 1 ) ], a = L.points[ Math.max( i - 2, 0 ) ], b = L.points[ Math.min( i + 2, L.points.length - 1 ) ];
			if ( L.skip[ i ] || used.some( ( u ) => Math.hypot( u[ 0 ] - P[ 0 ], u[ 1 ] - P[ 1 ] ) < 22 ) ) continue;
			const d = Math.hypot( b[ 0 ] - a[ 0 ], b[ 1 ] - a[ 1 ] ) || 1, ex = ( b[ 0 ] - a[ 0 ] ) / d, ez = ( b[ 1 ] - a[ 1 ] ) / d;
			const list = []; for ( const t of trails.directions( l, i ) ) { if ( list.length >= 4 || row + list.length >= rows ) break; if ( list.filter( ( o ) => o.dx * t.dx + o.dz * t.dz > 0.7 ).length < 2 ) list.push( t ); }
			if ( ! list.length ) continue;
			// on the side with the most room
			let side = 1; { let best = - 1; for ( const s of [ 1, - 1 ] ) { const q = trails.distance( P[ 0 ] - ez * s * ( L.half + 2 ), P[ 1 ] + ex * s * ( L.half + 2 ) ); if ( q > best ) { best = q; side = s; } } }
			const off = L.half + 0.45, x = P[ 0 ] - ez * side * off, z = P[ 1 ] + ex * side * off, y = L.y[ Math.min( i, L.y.length - 1 ) ], B = at( x, z ), m = new THREE.Matrix4(), tilt = new THREE.Matrix4().makeRotationZ( ( R() - 0.5 ) * 0.05 );
			used.push( P ); this.stats.signs ++;
			B.pole( m.makeTranslation( x, y - 0.5, z ).multiply( tilt ), 0.065, 2.75, { tint: WOOD[ 0 ], foot: y, seed: R() * 9 } );
			this.walk.posts.push( { x, z, y, h: 2.2, r: 0.07 } );
			list.forEach( ( t, k ) => {

				const km = t.distance >= 950 ? ( t.distance / 1000 ).toFixed( 1 ) + ' km' : Math.round( t.distance / 50 ) * 50 + ' m', name = t.place.name.toUpperCase(), yc = ( row + 0.5 ) * H;
				g.font = '700 33px system-ui, sans-serif'; g.textAlign = 'left'; g.fillText( name, 52, yc + 1, 470 ); const w = Math.min( g.measureText( name ).width, 470 );
				g.font = '500 25px system-ui, sans-serif'; if ( t.place.note ) g.fillText( t.place.note, 52 + w + 22, yc + 4, 730 - w - 40 );
				g.font = '700 30px system-ui, sans-serif'; g.textAlign = 'right'; g.fillText( km === '0 m' ? 'here' : km, 930, yc + 1 );
				const turn = Math.atan2( - t.dz, t.dx );
				B.arm( m.makeRotationY( turn ).setPosition( x + Math.cos( turn ) * 0.02 + Math.sin( turn ) * 0.085, y + 2.05 - k * 0.2, z - Math.sin( turn ) * 0.02 + Math.cos( turn ) * 0.085 ), 1.5, 0.16, 0.032, row, rows, { foot: y, seed: row, tint: WOOD[ 1 ], flip: false } );
				row ++;

			} );

		}
		this.sheet.needsUpdate = true;

	}

	// Fences where one side falls away, marker posts or cairns along the way, log steps where it is steep.
	_beside( at, trails, L, R, treeLine, density ) {

		const S = L.rule, N = L.points.length, m = new THREE.Matrix4(), q = new THREE.Quaternion(), e = new THREE.Euler(), one = new THREE.Vector3( 1, 1, 1 ), p = new THREE.Vector3(), land = trails.land;
		const dir = ( i ) => { const a = L.points[ Math.max( i - 1, 0 ) ], b = L.points[ Math.min( i + 1, N - 1 ) ], d = Math.hypot( b[ 0 ] - a[ 0 ], b[ 1 ] - a[ 1 ] ) || 1; return [ ( b[ 0 ] - a[ 0 ] ) / d, ( b[ 1 ] - a[ 1 ] ) / d ]; };
		const spot = ( i, off ) => { const [ dx, dz ] = dir( i ), P = L.points[ i ]; return [ P[ 0 ] - dz * off, P[ 1 ] + dx * off ]; };
		const free = ( i, off ) => { const [ x, z ] = spot( i, off ); return ! L.skip[ i ] && trails.distance( x, z ) > L.half + 0.18; }; // not on another path
		const wetNear = ( i ) => { for ( let k = Math.max( 0, i - 3 ); k <= Math.min( N - 1, i + 3 ); k ++ ) if ( L.skip[ k ] ) return true; return false; };
		// fences
		const off = L.half + S.shelf * 0.72; let run = [], side = 0;
		const fence = () => {

			if ( run.length >= 6 && R() < S.fences * density ) {

				this.stats.fences ++;
				let last = null;
				for ( const i of run ) {

					const [ x, z ] = spot( i, off * side ), y = L.y[ i ], lean = ( R() - 0.5 ) * 0.07;
					if ( ! last || R() > 0.04 ) at( x, z ).pole( m.makeRotationZ( lean ).setPosition( x, y - 0.45, z ), 0.055, 1.5, { sides: 6, tint: WOOD[ i % 4 ], foot: y, seed: i } );
					this.walk.posts.push( { x, z, y, h: 1, r: 0.06 } );
					if ( last ) for ( const h of [ 0.52, 0.92 ] ) { if ( R() < 0.05 ) continue; // one is always missing

						const dx = x - last.x, dz = z - last.z, dy = y - last.y, l = Math.hypot( dx, dz, dy );
						m.compose( p.set( last.x + dx / 2, last.y + dy / 2 + h + ( R() - 0.5 ) * 0.05, last.z + dz / 2 ), q.setFromEuler( e.set( 0, Math.atan2( - dz, dx ), Math.asin( dy / l ) + ( R() - 0.5 ) * 0.03, 'YZX' ) ), one );
						at( x, z ).box( m, [ l + 0.2, 0.09, 0.045 ], { tint: WOOD[ ( i + 1 ) % 4 ], foot: y - 0.4, seed: i + h } );

					}
					last = { x, y, z };

				}

			}
			run = [];

		};
		for ( let i = 6; i < N - 6; i += 2 ) {

			const [ dx, dz ] = dir( i ), P = L.points[ i ], y = L.y[ i ], drop = ( s ) => y - land.height( P[ 0 ] - dz * s * 9, P[ 1 ] + dx * s * 9 ), a = drop( 1 ), b = drop( - 1 ), s = a > b ? 1 : - 1, d = Math.max( a, b );
			if ( d > 4.2 && y > 5 && ! wetNear( i ) && free( i, off * s ) && ( ! run.length || s === side ) && run.length < 26 ) { side = s; run.push( i ); } else fence();

		}
		fence();
		// markers
		const gap = L.road ? 90 : 60;
		for ( let i = 24 + Math.floor( R() * 20 ); i < N - 20; i += Math.floor( gap * ( 0.75 + R() * 0.5 ) / Math.max( density, 0.2 ) ) ) {

			const s = R() < 0.5 ? 1 : - 1, o = ( L.half + 0.32 ) * s; if ( R() > S.markers || wetNear( i ) || ! free( i, o ) ) continue;
			const [ x, z ] = spot( i, o ), y = L.y[ i ], B = at( x, z );
			if ( y > treeLine * 0.85 ) { this.stats.cairns ++; let h = - 0.08, r = 0.34 + R() * 0.1; while ( r > 0.09 ) { const t = r * 0.42; B.stone( m.makeRotationY( R() * 6 ).setPosition( x + ( R() - 0.5 ) * r * 0.25, y + h + t * 0.4, z + ( R() - 0.5 ) * r * 0.25 ), [ r, t, r * ( 0.8 + R() * 0.3 ) ], { seed: R() * 20, foot: y, tint: STONE.map( ( c ) => c * ( 0.85 + R() * 0.3 ) ) } ); h += t * 1.25; r *= 0.76; } this.walk.posts.push( { x, z, y, h: h, r: 0.3 } ); continue; }
			this.stats.markers ++;
			const turn = R() * 6.28, lean = ( R() - 0.5 ) * 0.09;
			B.box( m.makeRotationFromEuler( e.set( lean, turn, lean ) ).setPosition( x, y + 0.3, z ), [ 0.1, 1.3, 0.1 ], { tint: WOOD[ i % 4 ], foot: y, seed: i } );
			B.box( m.makeRotationFromEuler( e.set( lean, turn, lean ) ).setPosition( x, y + 0.76, z ), [ 0.106, 0.1, 0.106 ], { tint: [ 0.75, 0.55, 0.05 ], kind: 2, foot: y } ); // yellow band
			this.walk.posts.push( { x, z, y, h: 0.95, r: 0.07 } );

		}
		// steps
		if ( ! L.road ) { let next = 0; for ( let i = 3; i < N - 3; i ++ ) {

			const g = L.y[ i + 2 ] - L.y[ i - 2 ]; if ( Math.abs( g ) < 1.4 || i < next || wetNear( i ) ) continue;
			next = i + 1; this.stats.steps ++;
			const [ dx, dz ] = dir( i ), P = L.points[ i ], l = L.half * 1.9 + R() * 0.15; m.makeRotationFromEuler( e.set( Math.PI / 2, 0, Math.atan2( dx, dz ) + Math.PI / 2, 'YXZ' ) );
			m.compose( p.set( P[ 0 ] - dz * l / 2, L.y[ i ] - 0.05, P[ 1 ] + dx * l / 2 ), q.setFromUnitVectors( new THREE.Vector3( 0, 1, 0 ), new THREE.Vector3( dz, ( R() - 0.5 ) * 0.05, - dx ).normalize() ), one );
			at( P[ 0 ], P[ 1 ] ).pole( m, 0.085, l, { sides: 7, tint: WOOD[ i % 4 ], taper: 0.05, foot: L.y[ i ] - 0.1, seed: i } );

		} }

	}

}
