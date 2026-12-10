// Package images handles upload decoding and thumbnail generation.
// Thumbnails are capped at 480px on the long edge and encoded as JPEG
// so card grids never download full-size originals.
package images

import (
	"bytes"
	"fmt"
	"image"
	_ "image/gif" // first frame
	"image/jpeg"
	_ "image/jpeg"
	_ "image/png"

	"golang.org/x/image/draw"
)

// Limits.
const (
	MaxUploadBytes = 12 << 20   // 12MB
	MaxDimension   = 8000       // decode guard (per edge)
	MaxPixels      = 40_000_000 // decode guard (width*height)
	ThumbEdge      = 480        // thumbnail long edge
	ThumbQuality   = 80
)

// Processed is a decoded upload ready for storage.
type Processed struct {
	ContentType string // canonical stored type ("image/jpeg" or original for gif/png passthrough)
	Width       int
	Height      int
	Blob        []byte // original bytes
	Thumb       []byte // JPEG thumbnail bytes
	ThumbWidth  int
	ThumbHeight int
}

// Process decodes raw upload bytes, validates them, and builds a JPEG
// thumbnail. GIF/PNG originals are kept byte-identical; thumbnails are
// always JPEG for size.
func Process(raw []byte, claimedType string) (Processed, error) {
	if len(raw) == 0 || len(raw) > MaxUploadBytes {
		return Processed{}, fmt.Errorf("image must be 1B..12MB")
	}
	// DecodeConfig reads only the header: reject absurd declared
	// dimensions and pixel counts before the full decode allocates the
	// pixel buffer.
	cfg, format, err := image.DecodeConfig(bytes.NewReader(raw))
	if err != nil {
		return Processed{}, fmt.Errorf("unsupported image (jpeg/png/gif only): %w", err)
	}
	if err := checkDimensions(cfg.Width, cfg.Height); err != nil {
		return Processed{}, err
	}
	img, _, err := image.Decode(bytes.NewReader(raw))
	if err != nil {
		return Processed{}, fmt.Errorf("unsupported image (jpeg/png/gif only): %w", err)
	}
	b := img.Bounds()
	w, h := b.Dx(), b.Dy()
	// Defense in depth: the decoder's reported config must agree with
	// the decoded bounds.
	if err := checkDimensions(w, h); err != nil {
		return Processed{}, err
	}
	tw, th := thumbSize(w, h, ThumbEdge)
	thumb := image.NewRGBA(image.Rect(0, 0, tw, th))
	draw.CatmullRom.Scale(thumb, thumb.Bounds(), img, b, draw.Over, nil)
	var tbuf bytes.Buffer
	if err := jpeg.Encode(&tbuf, thumb, &jpeg.Options{Quality: ThumbQuality}); err != nil {
		return Processed{}, err
	}
	ct := claimedType
	switch format {
	case "jpeg":
		ct = "image/jpeg"
	case "png":
		ct = "image/png"
	case "gif":
		ct = "image/gif"
	}
	return Processed{
		ContentType: ct, Width: w, Height: h, Blob: raw,
		Thumb: tbuf.Bytes(), ThumbWidth: tw, ThumbHeight: th,
	}, nil
}

// checkDimensions rejects non-positive, over-long-edge, and
// over-pixel-budget images before any allocation happens.
func checkDimensions(w, h int) error {
	if w <= 0 || h <= 0 || w > MaxDimension || h > MaxDimension {
		return fmt.Errorf("bad image dimensions %dx%d", w, h)
	}
	if w*h > MaxPixels {
		return fmt.Errorf("image too large %dx%d (max %d pixels)", w, h, MaxPixels)
	}
	return nil
}

func thumbSize(w, h, edge int) (int, int) {
	if edge < 1 {
		edge = 1
	}
	if w <= 0 || h <= 0 {
		return 1, 1
	}
	if w <= edge && h <= edge {
		return w, h
	}
	var tw, th int
	if w >= h {
		tw, th = edge, h*edge/w
	} else {
		tw, th = w*edge/h, edge
	}
	// A very thin image rounds the short edge to 0; keep it at least 1
	// so image.NewRGBA never gets an empty rectangle.
	if tw < 1 {
		tw = 1
	}
	if th < 1 {
		th = 1
	}
	return tw, th
}
