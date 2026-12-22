// Where rocks and debris belong. This file is the whole "design" of the system: habitats, the things that live in them, and
// how each landscape changes the mix. Everything else only carries it out.
//
// The rules are written once, against a tiny set of operations (`ops`). With `tslOps` they build a compute shader; with
// `jsOps` the same functions run on plain numbers, which is the CPU fallback. They cannot drift apart.
//
// 1. HABITATS turn terrain data into "how much is this place a …", each 0..1:
//      cliff    ground that levels out below something steep: rockfall and rubble piles
//      slope    steep ground where stones still come to rest
//      stream   beds and banks, from the erosion simulation's drainage map
//      tide     the line the last high tide left: driftwood, shells, wrack
//      shore    rocky stretches of beach, from the terrain's own hardness noise
//      forest   under trees
//      deposit  flat ground built up from sediment
//      open     everywhere else, thinly
//    and two that come from the big objects already placed, which is what makes clusters:
//      nearRock, nearLog    highest right at the foot of a boulder or log, gone a couple of radii away
//
// 2. Each KIND has a weight per habitat. The chance that a cell holds something is 1 − exp( −Σ weight·habitat·density ),
//    and the kind is drawn in proportion to its share. So a stream bed fills with rounded stones and a cliff foot with
//    angular ones, with no special cases.
//
// 3. Everything except the anchors is multiplied by a clumping noise and by nearRock / nearLog, so it gathers instead of
//    spreading evenly.

export const HABITATS = [ 'cliff', 'slope', 'stream', 'tide', 'shore', 'forest', 'deposit', 'open', 'nearRock', 'nearLog' ];

// size: metres. For rocks the radius, for logs and branches the half length, for ground cover a multiplier.
// `pow` skews the draw towards small ones. `solid` blocks the character.
export const LAYERS = {
	large: {
		cell: 11, kinds: [
			{ name: 'boulderA', type: 'rock', size: [ 0.6, 3.1 ], pow: 2.4, w: { cliff: 0.42, slope: 0.1, stream: 0.1, shore: 0.28, open: 0.012 } },
			{ name: 'boulderB', type: 'rock', size: [ 0.7, 2.9 ], pow: 2.2, w: { cliff: 0.34, slope: 0.1, shore: 0.2, forest: 0.03, open: 0.012 } },
			{ name: 'boulderC', type: 'rock', size: [ 0.5, 2.3 ], pow: 2, w: { cliff: 0.12, stream: 0.3, shore: 0.3, forest: 0.05, open: 0.01 } },
			{ name: 'slab', type: 'rock', size: [ 0.8, 3.4 ], pow: 2, w: { cliff: 0.34, slope: 0.14, open: 0.014 } },
			{ name: 'log', type: 'log', size: [ 1.5, 3.6 ], pow: 1.2, w: { forest: 0.3, tide: 0.3, stream: 0.05 } },
			{ name: 'snag', type: 'log', size: [ 1.6, 3.4 ], pow: 1.2, w: { forest: 0.12, tide: 0.22, stream: 0.05 } },
			{ name: 'stump', type: 'stump', size: [ 0.45, 0.85 ], pow: 1, w: { forest: 0.16 } },
		],
	},
	medium: {
		cell: 2.3, kinds: [
			{ name: 'cobble', type: 'rock', round: 1, size: [ 0.1, 0.42 ], pow: 2, w: { stream: 0.75, shore: 0.6, tide: 0.06, deposit: 0.05, nearRock: 0.35, open: 0.004 } },
			{ name: 'angular', type: 'rock', size: [ 0.12, 0.55 ], pow: 2, w: { cliff: 1.3, slope: 0.34, nearRock: 1.1, deposit: 0.04, open: 0.012 } },
			{ name: 'shard', type: 'rock', size: [ 0.12, 0.5 ], pow: 1.8, w: { cliff: 0.45, slope: 0.3, nearRock: 0.6, open: 0.01 } },
			{ name: 'driftwood', type: 'wood', drift: 1, size: [ 0.45, 1.3 ], pow: 1.4, w: { tide: 0.9, stream: 0.03 } },
			{ name: 'branch', type: 'wood', size: [ 0.4, 1.1 ], pow: 1.3, w: { forest: 0.16, tide: 0.25, nearLog: 0.5 } },
		],
	},
	near: {
		cell: 0.55, kinds: [
			{ name: 'pebbles', type: 'rock', round: 1, size: [ 0.7, 1.45 ], pow: 1.2, w: { stream: 1.7, shore: 1.5, tide: 1.1, deposit: 0.22, nearRock: 0.3, open: 0.012 } },
			{ name: 'gravel', type: 'rock', size: [ 0.7, 1.6 ], pow: 1.2, w: { cliff: 2.2, slope: 0.6, nearRock: 1.5, deposit: 0.12, open: 0.02 } },
			{ name: 'twigs', type: 'wood', size: [ 0.6, 1.3 ], pow: 1, w: { forest: 0.6, nearLog: 0.9, tide: 0.9, stream: 0.04 } },
			{ name: 'litter', type: 'wood', size: [ 0.8, 1.5 ], pow: 1, w: { forest: 1.3, nearLog: 1.3 } },
			{ name: 'shells', type: 'shell', oneLod: true, size: [ 0.7, 1.5 ], pow: 1.6, w: { tide: 0.42, shore: 0.05 } },
		],
	},
};

// Landscapes: multipliers on kinds (default 1) and how surfaces look. moss, lichen, dust, bleach: 0..1.
export const LANDSCAPES = {
	Alpine: { mix: { boulderC: 0.4, cobble: 0.6, slab: 1.7, angular: 1.7, shard: 2, gravel: 1.6, pebbles: 0.8, log: 0.7, driftwood: 0.8, shells: 0 }, moss: 0.15, lichen: 0.75, dust: 0, bleach: 0.5 },
	Desert: { mix: { boulderC: 0.3, cobble: 0.35, slab: 2.4, angular: 1.1, shard: 1.7, gravel: 0.9, pebbles: 0.7, log: 0.15, snag: 0.35, stump: 0.1, branch: 0.5, litter: 0.2, twigs: 0.5, driftwood: 0.7, shells: 0.5 }, moss: 0, lichen: 0.06, dust: 0.85, bleach: 0.85 },
	Coastal: { mix: { boulderC: 1.4, cobble: 1.3, pebbles: 1.25, driftwood: 1.6, shells: 1.6, log: 1.1, snag: 1.2 }, moss: 0.35, lichen: 0.35, dust: 0.1, bleach: 0.9 },
	Forest: { mix: { log: 1.7, snag: 1.5, stump: 1.7, branch: 1.7, twigs: 1.4, litter: 1.5, boulderC: 1.3, slab: 0.6, gravel: 0.7 }, moss: 0.95, lichen: 0.2, dust: 0, bleach: 0.3 },
	River: { mix: { boulderC: 2.2, cobble: 2.1, pebbles: 1.8, boulderA: 0.8, slab: 0.4, angular: 0.6, shard: 0.5, gravel: 0.7, log: 1.2, driftwood: 1.6, shells: 0 }, moss: 0.6, lichen: 0.15, dust: 0, bleach: 0.6 },
};
// which one a terrain preset gets when the panel says "match the land"
export const MATCH = { Coastal: 'Coastal', Islands: 'Coastal', Alpine: 'Alpine', Mountains: 'Alpine', Desert: 'Desert', 'Rolling Hills': 'Forest' };

// ------------------------------------------------------------ the rules, generic over `o`

/** Site: { y, slope, above, curv, flow, sediment, forest, hard, mask }. Returns one value per habitat, in HABITATS order. */
export function habitats( o, s, nearRock, nearLog ) {

	const { mul, add, sub, exp, ss } = o;
	const level = ss( 0.55, 0.28, s.slope );
	const tideAt = add( 1.15, mul( sub( s.hard, 0.5 ), 1.2 ) ), dy = mul( sub( s.y, tideAt ), 3.4 );
	return [
		mul( mul( ss( 0.62, 1.02, s.above ), ss( 0.98, 0.5, s.slope ) ), add( 0.4, mul( 0.6, ss( 0.44, 0.6, s.curv ) ) ) ),
		mul( ss( 0.4, 0.66, s.slope ), ss( 1.1, 0.82, s.slope ) ),
		mul( mul( ss( 0.28, 0.42, s.flow ), level ), ss( 0.3, 1.6, s.y ) ),
		mul( exp( mul( mul( dy, dy ), - 1 ) ), level ),
		mul( mul( ss( - 4, - 0.8, s.y ), ss( 2.6, 1.1, s.y ) ), mul( ss( 0.5, 0.64, s.hard ), ss( 0.75, 0.4, s.slope ) ) ),
		s.forest,
		mul( mul( ss( 0.25, 1.4, s.sediment ), ss( 0.32, 0.1, s.slope ) ), ss( 2, 4.5, s.y ) ),
		mul( ss( 0.62, 0.3, s.slope ), ss( 2, 5, s.y ) ),
		nearRock, nearLog,
	];

}

/** Can anything lie here at all? Deep water, cliffs, exclusion zones and custom masks (roads) say no. */
export const rests = ( o, s, slopeLimit ) => o.mul( o.mul( o.ss( slopeLimit, o.mul( slopeLimit, 0.8 ), s.slope ), o.ss( - 9, - 4, s.y ) ), s.mask );

/** Σ weight · habitat for every kind of a layer. `mix( i )` is the landscape's multiplier for kind i. */
export const scores = ( o, layer, H, mix ) => layer.kinds.map( ( k, i ) => {

	let sum = null;
	HABITATS.forEach( ( h, j ) => { if ( k.w[ h ] ) sum = sum === null ? o.mul( H[ j ], k.w[ h ] ) : o.add( sum, o.mul( H[ j ], k.w[ h ] ) ); } );
	return o.mul( sum, mix( i ) );

} );

/** 0.15 … 2: clumping. `n` is a noise value, −1 … 1. */
export const clump = ( o, n ) => o.add( 0.15, o.mul( 1.85, o.ss( - 0.3, 0.5, n ) ) );

/** How strongly a big object draws small ones to its foot. d: distance from its surface, r: its radius. */
export const skirt = ( o, d, r ) => o.exp( o.mul( o.max( d, 0 ), o.div( - 1.35, r ) ) );

// ------------------------------------------------------------ plain-number versions

const clamp01 = ( x ) => Math.min( 1, Math.max( 0, x ) );
export const jsOps = {
	add: ( a, b ) => a + b, sub: ( a, b ) => a - b, mul: ( a, b ) => a * b, div: ( a, b ) => a / b, max: Math.max, exp: Math.exp,
	ss: ( a, b, x ) => { const t = clamp01( ( x - a ) / ( b - a ) ); return t * t * ( 3 - 2 * t ); },
};
// the same integer hash as terrain/noise.js, bit for bit
export function hash( x, y, seed ) {

	let h = ( Math.imul( x | 0, 1597334677 ) ^ Math.imul( y | 0, - 482951495 ) ^ Math.imul( seed | 0, - 2048144777 ) ) >>> 0;
	h = Math.imul( h ^ ( h >>> 15 ), - 1425107063 ) >>> 0;
	h = Math.imul( h ^ ( h >>> 13 ), - 1028477387 ) >>> 0;
	h = ( h ^ ( h >>> 16 ) ) >>> 0;
	return ( h >>> 8 ) / 16777216;

}
export function simplexJS( x, y, seed ) {

	const F = 0.36602540378, G = 0.2113248654, ix = Math.floor( x + ( x + y ) * F ), iy = Math.floor( y + ( x + y ) * F ), ax = x - ix + ( ix + iy ) * G, ay = y - iy + ( ix + iy ) * G, m = ax >= ay ? 1 : 0;
	let n = 0;
	for ( const [ ox, oy, dx, dy ] of [ [ 0, 0, ax, ay ], [ m, 1 - m, ax - m + G, ay - 1 + m + G ], [ 1, 1, ax - 1 + 2 * G, ay - 1 + 2 * G ] ] ) {

		const w = Math.max( 0.5 - dx * dx - dy * dy, 0 ), a = hash( ix + ox, iy + oy, seed ) * Math.PI * 2;
		n += w ** 4 * ( Math.cos( a ) * dx + Math.sin( a ) * dy );

	}
	return n * 99.2;

}
