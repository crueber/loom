package images

import (
	"bytes"
	"encoding/binary"
	"hash/crc32"
	"image"
	"image/color"
	"image/png"
	"strings"
	"testing"
)

// pngHeaderBytes builds a PNG signature + IHDR (and IEND) with the given
// declared dimensions but no pixel data: enough for image.DecodeConfig
// to report the header, exactly the crafted-input shape the guard is
// meant to reject before a full decode allocates anything.
func pngHeaderBytes(w, h uint32) []byte {
	var buf bytes.Buffer
	buf.Write([]byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'})
	ihdr := make([]byte, 13)
	binary.BigEndian.PutUint32(ihdr[0:], w)
	binary.BigEndian.PutUint32(ihdr[4:], h)
	ihdr[8] = 8 // bit depth
	ihdr[9] = 2 // color type: truecolor
	chunk := append([]byte("IHDR"), ihdr...)
	var word [4]byte
	binary.BigEndian.PutUint32(word[:], uint32(len(ihdr)))
	buf.Write(word[:])
	buf.Write(chunk)
	binary.BigEndian.PutUint32(word[:], crc32.ChecksumIEEE(chunk))
	buf.Write(word[:])

	buf.Write([]byte{0, 0, 0, 0})
	iend := []byte("IEND")
	buf.Write(iend)
	binary.BigEndian.PutUint32(word[:], crc32.ChecksumIEEE(iend))
	buf.Write(word[:])
	return buf.Bytes()
}

func TestProcessRejectsHugeHeaderDimension(t *testing.T) {
	// A declared width far past MaxDimension must be rejected from the
	// header alone (no pixel allocation).
	_, err := Process(pngHeaderBytes(100000, 100), "image/png")
	if err == nil || !strings.Contains(err.Error(), "dimensions") {
		t.Fatalf("huge header dimension: got %v, want a dimensions error", err)
	}
}

func TestProcessRejectsPixelBudget(t *testing.T) {
	// 8000x8000 passes the per-edge cap but exceeds MaxPixels.
	if 8000*8000 <= MaxPixels {
		t.Fatalf("test assumes 8000x8000 > MaxPixels (%d)", MaxPixels)
	}
	_, err := Process(pngHeaderBytes(8000, 8000), "image/png")
	if err == nil || !strings.Contains(err.Error(), "too large") {
		t.Fatalf("pixel budget: got %v, want a too-large error", err)
	}
}

func TestProcessAcceptsSmallPNG(t *testing.T) {
	img := image.NewRGBA(image.Rect(0, 0, 24, 12))
	for i := range img.Pix {
		img.Pix[i] = 0x40
	}
	img.Set(3, 3, color.RGBA{R: 255, A: 255})
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	proc, err := Process(buf.Bytes(), "image/png")
	if err != nil {
		t.Fatalf("small png rejected: %v", err)
	}
	if proc.Width != 24 || proc.Height != 12 {
		t.Fatalf("dims = %dx%d, want 24x12", proc.Width, proc.Height)
	}
	if proc.ContentType != "image/png" {
		t.Fatalf("content type = %q", proc.ContentType)
	}
	if proc.ThumbWidth != 24 || proc.ThumbHeight != 12 {
		t.Fatalf("thumb dims = %dx%d, want 24x12", proc.ThumbWidth, proc.ThumbHeight)
	}
	if len(proc.Thumb) == 0 {
		t.Fatal("missing thumbnail bytes")
	}
}

func TestProcessRejectsNonImage(t *testing.T) {
	if _, err := Process([]byte("not an image"), "image/png"); err == nil {
		t.Fatal("non-image bytes should be rejected")
	}
	if _, err := Process(nil, "image/png"); err == nil {
		t.Fatal("empty upload should be rejected")
	}
}

func TestThumbSizeClampsShortEdge(t *testing.T) {
	cases := []struct {
		w, h, edge int
		tw, th     int
	}{
		{1, 8000, 480, 1, 480}, // short edge rounds to 0 -> clamp 1
		{8000, 1, 480, 480, 1}, // same on the other axis
		{800, 600, 480, 480, 360},
		{100, 100, 480, 100, 100}, // already small: unchanged
		{8000, 8000, 480, 480, 480},
		{2, 8000, 480, 1, 480},
		{0, 0, 480, 1, 1},
	}
	for _, c := range cases {
		tw, th := thumbSize(c.w, c.h, c.edge)
		if tw != c.tw || th != c.th {
			t.Errorf("thumbSize(%d,%d,%d) = %d,%d want %d,%d",
				c.w, c.h, c.edge, tw, th, c.tw, c.th)
		}
		if tw < 1 || th < 1 {
			t.Errorf("thumbSize(%d,%d,%d) produced a zero edge: %d,%d", c.w, c.h, c.edge, tw, th)
		}
	}
}

func TestCheckDimensions(t *testing.T) {
	if err := checkDimensions(10, 10); err != nil {
		t.Fatalf("10x10 should pass: %v", err)
	}
	for _, d := range [][2]int{{0, 10}, {10, 0}, {-1, 10}, {MaxDimension + 1, 1}, {1, MaxDimension + 1}} {
		if err := checkDimensions(d[0], d[1]); err == nil {
			t.Errorf("%dx%d should be rejected", d[0], d[1])
		}
	}
}
