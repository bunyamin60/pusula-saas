// Rules v1: the existing board, shapes, placement points and line/combo rules.
// Changing the catalogue or scoring requires a new attempt rules version.
import { BLOCK_SHAPES, TRAY_SIZE, PLACE_POINTS, LINE_POINTS, emptyBoard, pieceFits, placePiece, findFullLines, clearLines, anyTrayPieceFits, type Board, type BlockShape } from "@/lib/blockShapes";
export const BLAST_RULES_VERSION = 1;
export const BLAST_BATCH_SIZE = 30;
export const BLAST_MAX_MOVES = 1200;
export const BLAST_SEQUENCE_SIZE = BLAST_MAX_MOVES + TRAY_SIZE;
export type BlastMove = { slot: number; row: number; col: number };
export type BlastReplay = { board: Board; tray: (BlockShape|null)[]; score: number; combo: number; over: boolean; needsPieces: boolean };

export function parseBlastMoves(value: unknown): BlastMove[] | null {
  if (!Array.isArray(value) || value.length > BLAST_MAX_MOVES) return null;
  const result: BlastMove[] = [];
  for (const m of value) {
    if (!m || typeof m !== "object" || Array.isArray(m) || Object.keys(m).sort().join(",") !== "col,row,slot" ||
      !Number.isInteger(m.slot) || m.slot<0 || m.slot>=3 || !Number.isInteger(m.row) || m.row<0 || m.row>=8 || !Number.isInteger(m.col) || m.col<0 || m.col>=8) return null;
    result.push({slot:m.slot,row:m.row,col:m.col});
  }
  return result;
}
export function replayBlast(pieces: readonly number[], moves: readonly BlastMove[]): BlastReplay {
  if (pieces.length < TRAY_SIZE || pieces.length > BLAST_SEQUENCE_SIZE || pieces.some(i=>!Number.isInteger(i)||!BLOCK_SHAPES[i]) || moves.length>BLAST_MAX_MOVES) throw Error("blast-invalid-history");
  let board=emptyBoard(),score=0,combo=0,cursor=0;
  let tray:(BlockShape|null)[]=[];
  function draw() { tray=pieces.slice(cursor,cursor+TRAY_SIZE).map(i=>BLOCK_SHAPES[i]);cursor+=TRAY_SIZE; }
  draw();
  for (const m of moves) {
    const shape=tray[m.slot];
    if (!shape || !Number.isInteger(m.row) || !Number.isInteger(m.col) || !pieceFits(board,shape.cells,m.row,m.col)) throw Error("blast-invalid-move");
    board=placePiece(board,shape.cells,m.row,m.col,shape.colorId);tray[m.slot]=null;
    const lines=findFullLines(board),count=lines.rows.length+lines.cols.length;
    combo=count>0?combo+1:0;
    score+=shape.cells.length*PLACE_POINTS+count*LINE_POINTS*combo;
    board=clearLines(board,lines.rows,lines.cols);
    if (tray.every(p=>p===null)) draw();
  }
  const needsPieces=tray.length<TRAY_SIZE;
  return {board,tray:needsPieces?[null,null,null]:tray,score,combo,needsPieces,
    over:moves.length===BLAST_MAX_MOVES || (!needsPieces&&!anyTrayPieceFits(board,tray))};
}
