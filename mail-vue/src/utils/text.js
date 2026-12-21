let ctx

export function getTextWidth(text, font = '14px sans-serif') {
    // Measurement doesn't require a visible or high-resolution canvas.
    ctx ??= document.createElement('canvas').getContext('2d');
    ctx.font = font;
    return ctx.measureText(text).width;
}