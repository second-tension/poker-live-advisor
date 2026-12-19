import { RoiBox } from '../types/poker';

export const DEFAULT_6MAX_ROIS: RoiBox[] = [
  // Hero hole cards (bottom, left of Hero nameplate on PokerStars & 6-max clients)
  { id: 'hero_1', label: 'Hero Carta 1 (sx)', category: 'hero_card', x: 0.365, y: 0.69, w: 0.032, h: 0.145, cardIndex: 0 },
  { id: 'hero_2', label: 'Hero Carta 2 (dx)', category: 'hero_card', x: 0.398, y: 0.695, w: 0.062, h: 0.145, cardIndex: 1 },

  // Community board cards (center)
  { id: 'board_1', label: 'Flop 1', category: 'board_card', x: 0.335, y: 0.42, w: 0.056, h: 0.125, cardIndex: 0 },
  { id: 'board_2', label: 'Flop 2', category: 'board_card', x: 0.400, y: 0.42, w: 0.056, h: 0.125, cardIndex: 1 },
  { id: 'board_3', label: 'Flop 3', category: 'board_card', x: 0.465, y: 0.42, w: 0.056, h: 0.125, cardIndex: 2 },
  { id: 'board_4', label: 'Turn', category: 'board_card', x: 0.530, y: 0.42, w: 0.056, h: 0.125, cardIndex: 3 },
  { id: 'board_5', label: 'River', category: 'board_card', x: 0.595, y: 0.42, w: 0.056, h: 0.125, cardIndex: 4 },

  // Pot (center above board)
  { id: 'pot', label: 'Piatto (Pot)', category: 'pot', x: 0.415, y: 0.30, w: 0.17, h: 0.075 },

  // Seat 0 (Hero bottom center-right nameplate: stack sits in bottom half of nameplate)
  { id: 'seat_0_stack', label: 'S0 Stack (Hero)', category: 'seat_stack', x: 0.455, y: 0.805, w: 0.145, h: 0.055, seatIndex: 0 },
  { id: 'seat_0_bet', label: 'S0 Bet (Hero)', category: 'seat_bet', x: 0.465, y: 0.695, w: 0.11, h: 0.045, seatIndex: 0 },

  // Seat 1 (Bottom Left)
  { id: 'seat_1_stack', label: 'S1 Stack', category: 'seat_stack', x: 0.08, y: 0.685, w: 0.17, h: 0.055, seatIndex: 1 },
  { id: 'seat_1_bet', label: 'S1 Bet', category: 'seat_bet', x: 0.27, y: 0.61, w: 0.10, h: 0.045, seatIndex: 1 },

  // Seat 2 (Top Left)
  { id: 'seat_2_stack', label: 'S2 Stack', category: 'seat_stack', x: 0.09, y: 0.395, w: 0.17, h: 0.055, seatIndex: 2 },
  { id: 'seat_2_bet', label: 'S2 Bet', category: 'seat_bet', x: 0.27, y: 0.38, w: 0.11, h: 0.045, seatIndex: 2 },

  // Seat 3 (Top Center)
  { id: 'seat_3_stack', label: 'S3 Stack', category: 'seat_stack', x: 0.40, y: 0.255, w: 0.16, h: 0.055, seatIndex: 3 },
  { id: 'seat_3_bet', label: 'S3 Bet', category: 'seat_bet', x: 0.445, y: 0.295, w: 0.11, h: 0.045, seatIndex: 3 },

  // Seat 4 (Top Right)
  { id: 'seat_4_stack', label: 'S4 Stack', category: 'seat_stack', x: 0.74, y: 0.395, w: 0.17, h: 0.055, seatIndex: 4 },
  { id: 'seat_4_bet', label: 'S4 Bet', category: 'seat_bet', x: 0.62, y: 0.38, w: 0.11, h: 0.045, seatIndex: 4 },

  // Seat 5 (Bottom Right)
  { id: 'seat_5_stack', label: 'S5 Stack', category: 'seat_stack', x: 0.75, y: 0.685, w: 0.17, h: 0.055, seatIndex: 5 },
  { id: 'seat_5_bet', label: 'S5 Bet', category: 'seat_bet', x: 0.63, y: 0.61, w: 0.10, h: 0.045, seatIndex: 5 },
];
