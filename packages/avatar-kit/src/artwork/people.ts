import { people } from '../presets';
import { companionPen } from './companion';
import { drawWorkwear, drawHeadgear } from './people-workwear';
import { mix, type AvatarPose } from './pose';
import type { VectorPen } from './vector';

export type PortraitId = (typeof people)[number][0];
type Hair = 'bob' | 'bun' | 'crop' | 'waves' | 'puffs' | 'braids' | 'quiff' | 'scarf' | 'curls' | 'fringe' | 'bald';
interface Portrait {
  skin: string;
  hair: Hair;
  color: string;
  shirt: string;
  glasses?: boolean;
  beard?: boolean;
}

const peach = '#ffceaa',
  gold = '#e99a60',
  chestnut = '#bb6f4a',
  umber = '#925136',
  honey = '#f8b980';
const plum = '#412b43',
  black = '#282439',
  silver = '#b2b9ce',
  copper = '#a94128',
  brown = '#60362f';

const designs: Record<PortraitId, Portrait> = {
  'person-engineer': { skin: chestnut, hair: 'braids', color: plum, shirt: '#336fc3' },
  'person-doctor': { skin: gold, hair: 'bun', color: silver, shirt: '#d7ebf3', glasses: true },
  'person-chef': { skin: honey, hair: 'crop', color: brown, shirt: '#e1eafa', beard: true },
  'person-astronaut': { skin: umber, hair: 'fringe', color: black, shirt: '#9b9ee4' },
  'person-florist': { skin: peach, hair: 'waves', color: copper, shirt: '#289a83' },
  'person-pilot': { skin: gold, hair: 'bob', color: black, shirt: '#334675' },
  'person-coder': { skin: honey, hair: 'quiff', color: '#56428b', shirt: '#24a3a4', glasses: true },
  'person-teacher': { skin: chestnut, hair: 'scarf', color: '#178679', shirt: '#efae3f' },
  'person-firefighter': { skin: honey, hair: 'waves', color: brown, shirt: '#273855' },
  'person-violinist': { skin: umber, hair: 'puffs', color: plum, shirt: '#974f96' },
  'person-scientist': { skin: chestnut, hair: 'bald', color: silver, shirt: '#c4e5ec', glasses: true, beard: true },
  'person-photographer': { skin: peach, hair: 'fringe', color: black, shirt: '#e76945' },
  'person-nurse': { skin: umber, hair: 'curls', color: black, shirt: '#358fbd' },
  'person-painter': { skin: honey, hair: 'bob', color: '#294761', shirt: '#39668a' },
  'person-mechanic': { skin: gold, hair: 'bun', color: '#993b32', shirt: '#496394' },
  'person-sailor': { skin: peach, hair: 'crop', color: '#71798f', shirt: '#4476ae', beard: true },
  'person-dj': { skin: chestnut, hair: 'quiff', color: '#dd4779', shirt: '#7442ad' },
  'person-farmer': { skin: honey, hair: 'braids', color: '#8b492d', shirt: '#568546' },
  'person-detective': { skin: umber, hair: 'crop', color: plum, shirt: '#b17b46', beard: true },
  'person-courier': { skin: peach, hair: 'crop', color: '#433144', shirt: '#e3573b' },
  'person-librarian': { skin: peach, hair: 'waves', color: silver, shirt: '#a44976', glasses: true },
  'person-diver': { skin: gold, hair: 'fringe', color: '#27354c', shirt: '#1b6176' },
  'person-director': { skin: gold, hair: 'curls', color: '#49313b', shirt: '#313755', glasses: true },
  'person-magician': { skin: chestnut, hair: 'bob', color: '#643982', shirt: '#733694' },
};

const fringe: Partial<Record<Hair, string>> = {
  bob: 'M18 56Q9 15 50 15Q89 15 82 55L73 37H52L49 29L46 37H27Z',
  crop: 'M18 52Q10 19 47 17Q84 16 82 51L72 35Q54 40 30 33Z',
  fringe: 'M18 55Q11 17 48 17Q85 15 81 50L70 34L64 39L56 32L43 40L43 34L29 40Z',
  braids: 'M18 55Q9 17 49 17Q89 17 82 54Q78 41 50 30Q25 43 18 55Z',
  waves: 'M17 57Q3 15 42 13Q74 3 84 37L81 55Q68 48 62 29Q51 43 27 39Z',
  bun: 'M18 53Q13 15 49 15Q86 12 82 54Q67 47 59 28Q46 41 25 40Z',
  scarf: 'M19 47Q38 44 53 29Q64 41 81 44V24H19Z',
  puffs: 'M18 52Q10 16 50 16Q87 16 82 52L70 39Q57 39 50 29Q45 38 29 39Z',
  quiff: 'M19 53Q8 37 21 21L15 13Q30 15 49 9Q78 3 84 29Q88 43 80 51L71 31Q54 41 28 36Z',
};

export function drawPerson(c: VectorPen, p: AvatarPose) {
  const id = people[p.index][0];
  const { skin, hair, color, shirt, glasses, beard } = designs[id];
  const pen = companionPen(c, p);
  const { path: P, disk: D, oval: O, line: L, rect: R, face, cream, sway } = pen;
  const shadow = mix(skin, '#842336', 0.26);
  const locks = p.dark ? mix(color, '#eeeaff', 0.13) : color;
  const shine = mix(locks, '#f5ddeb', 0.24);
  const blush = mix(skin, '#f34253', 0.48);

  const sides = [-1, 1];

  // Keep the shoulders planted as the head tilts toward the current activity.
  if (hair === 'bob') R(15, 20, 70, 64, 22, locks);
  if (hair === 'waves') {
    for (const side of sides) {
      D(50 + 23 * side, 46, 15, locks);
      D(50 + 27 * side, 65, 17, locks);
      D(50 + 18 * side, 73, 13, locks);
    }
  }
  if (hair === 'braids')
    for (const side of sides) {
      for (let i = 0; i < 3; i++) D(50 + side * (27 + i * 2 + sway * i), 58 + i * 10, 9 - i, locks);
      D(50 + side * 32, 81, 4, '#fa6756');
    }
  if (hair === 'scarf') P('M16 43Q12 73 7 81Q50 96 93 81Q88 73 84 43Z', locks);
  P('M18 88Q20 69 50 69Q80 69 82 88Q82 95 73 95H27Q18 95 18 88Z', shirt);
  P('M35 74Q50 95 65 74', mix(shirt, '#272449', 0.32));
  R(41, 65, 18, 15, 7, shadow);

  c.save();
  c.translate(50, 73);
  c.rotate(0.065 * sway);
  c.translate(-50, -73);
  if (id === 'person-astronaut') {
    D(50, 47, 43, '#6465ab');
    D(50, 47, 40, '#dfedff');
    D(50, 47, 34, '#363265');
    for (const x of [6, 82]) R(x, 40, 12, 24, 5, '#8e8ee1');
  }
  if (hair === 'bun') {
    D(67, 22, 15, locks);
    P('M62 13Q70 10 75 19', shine, 4);
    P('M54 19L72 30', '#f47962', 6);
  }
  if (hair === 'puffs')
    for (const x of [20, 80]) {
      D(x, 28, 16, locks);
      D(x, 20, 11, locks);
      D(x - 6, 25, 6, shine);
    }
  if (hair === 'scarf') {
    P('M12 56Q6 13 49 10Q93 11 88 56Q84 84 54 88Q20 83 12 56Z', locks);
    P('M20 49Q17 14 51 15Q76 16 80 41Q60 12 20 49Z', shine);
  } else if (hair === 'bald') {
    for (const side of sides) D(50 + side * 27, 44, 12, locks);
  } else {
    O(50, 42, 34, id === 'person-astronaut' ? 26 : 30, locks);
  }
  if (hair !== 'scarf')
    for (const side of sides) {
      D(50 + side * 29, 55, 7, skin);
      D(50 + side * 30, 55, 3, shadow);
    }
  R(21, hair === 'bald' ? 17 : 23, 58, hair === 'bald' ? 61 : 55, 26, skin);
  if (beard) {
    P('M21 49Q28 64 39 61Q50 57 61 61Q72 64 79 49Q81 79 50 82Q19 79 21 49Z', locks);
    O(50, 62, 10, 7, skin);
    P('M45 75Q50 77 55 75', shine, 3);
  }
  if (hair === 'curls') {
    for (const [x, y, r] of [
      [22, 35, 12],
      [32, 25, 15],
      [47, 20, 14],
      [63, 22, 14],
      [76, 32, 12],
    ])
      D(x, y, r, locks);
    D(29, 22, 5, shine);
    D(41, 16, 4, shine);
  }
  const bang = fringe[hair];
  if (bang) P(bang, locks);
  if (hair === 'quiff' || hair === 'waves' || hair === 'bun') P('M29 29Q38 29 47 21', shine, 4);
  if (hair === 'bob') L(29, 31, 38, 31, 3, shine);
  for (const side of sides) O(50 + side * 21, 60, 4.7, 2.8, blush);
  if (glasses) {
    const rim = skin === chestnut ? '#40263c' : '#323047';
    for (const x of [37, 63]) {
      D(x, 53, 11.6, rim);
      D(x, 53, 8.8, mix(skin, cream, 0.38));
    }
    L(47, 52, 53, 52, 3, rim);
  }
  drawHeadgear(id, pen);
  face(50, 53, 13, skin === umber ? '#170f21' : pen.ink);
  c.restore();
  drawWorkwear(id, pen);
}
