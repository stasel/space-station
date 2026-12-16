-- Where a service's card sits on its project's canvas (the top-left corner, in canvas units). NULL until someone moves
-- it or arranges the canvas: the page places such a card itself, after the placed ones.
ALTER TABLE services ADD COLUMN canvas_x REAL;
ALTER TABLE services ADD COLUMN canvas_y REAL;
