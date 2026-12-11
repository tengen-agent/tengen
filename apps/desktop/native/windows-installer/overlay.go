package main

import (
	"bytes"
	"crypto/sha256"
	"debug/pe"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"os"
)

const (
	overlayFormatVersion uint32 = 1
	overlayHeaderSize           = 64
	// Scan up to 4 MiB past the end of PE sections so small trailing tool/align
	// padding before the header is tolerated while staying fast.
	overlayMaxScanBytes int64 = 4 * 1024 * 1024
)

// Constructed dynamically so the literal magic sequence never appears verbatim
// inside the executable's own PE sections.
func overlayMagic() []byte {
	return append([]byte("TENGEN_INNO_"), []byte("OVL1")...)
}

// OverlayHeader sits immediately before the raw embedded Inno Setup payload in
// the PE overlay. Placing metadata at the start of the overlay (rather than
// EOF) keeps the locator valid even after Authenticode signtool appends a
// WIN_CERTIFICATE table at the end of the file.
type OverlayHeader struct {
	HeaderOffset  int64
	PayloadOffset int64
	PayloadSize   int64
	PayloadSHA256 [32]byte
}

// peSectionsEnd returns the highest raw file offset covered by any PE section.
func peSectionsEnd(r io.ReaderAt) (int64, error) {
	file, err := pe.NewFile(r)
	if err != nil {
		return 0, fmt.Errorf("parse PE header: %w", err)
	}
	defer file.Close()

	var maxEnd int64
	for _, section := range file.Sections {
		end := int64(section.Offset) + int64(section.Size)
		if end > maxEnd {
			maxEnd = end
		}
	}
	if maxEnd <= 0 {
		return 0, errors.New("PE image has no section data")
	}
	return maxEnd, nil
}

// FindOverlay locates and validates the embedded Inno Setup payload header
// inside a PE executable.
func FindOverlay(r io.ReaderAt, fileSize int64) (OverlayHeader, error) {
	sectionsEnd, err := peSectionsEnd(r)
	if err != nil {
		return OverlayHeader{}, err
	}
	if sectionsEnd >= fileSize {
		return OverlayHeader{}, errors.New("installer payload overlay not found")
	}

	scanLimit := fileSize - sectionsEnd
	if scanLimit > overlayMaxScanBytes {
		scanLimit = overlayMaxScanBytes
	}
	if scanLimit < overlayHeaderSize {
		return OverlayHeader{}, errors.New("installer payload overlay is truncated")
	}

	window := make([]byte, scanLimit)
	if _, err := r.ReadAt(window, sectionsEnd); err != nil && !errors.Is(err, io.EOF) {
		return OverlayHeader{}, fmt.Errorf("read PE overlay region: %w", err)
	}

	magic := overlayMagic()
	searchFrom := 0
	for {
		idx := bytes.Index(window[searchFrom:], magic)
		if idx < 0 {
			return OverlayHeader{}, errors.New("installer payload magic not found in PE overlay")
		}
		candidate := searchFrom + idx
		if candidate+overlayHeaderSize > len(window) {
			return OverlayHeader{}, errors.New("installer payload header is incomplete")
		}

		headerBytes := window[candidate : candidate+overlayHeaderSize]
		version := binary.LittleEndian.Uint32(headerBytes[16:20])
		payloadSize := binary.LittleEndian.Uint64(headerBytes[24:32])
		headerOffset := sectionsEnd + int64(candidate)
		payloadOffset := headerOffset + overlayHeaderSize

		if version == overlayFormatVersion &&
			payloadSize > 0 &&
			payloadSize <= uint64(fileSize-payloadOffset) {
			var digest [32]byte
			copy(digest[:], headerBytes[32:64])
			return OverlayHeader{
				HeaderOffset:  headerOffset,
				PayloadOffset: payloadOffset,
				PayloadSize:   int64(payloadSize),
				PayloadSHA256: digest,
			}, nil
		}

		searchFrom = candidate + 1
	}
}

// EncodeOverlayHeader serializes a 64-byte header matching FindOverlay.
func EncodeOverlayHeader(payloadSize uint64, payloadSHA256 [32]byte) []byte {
	header := make([]byte, overlayHeaderSize)
	copy(header[0:16], overlayMagic())
	binary.LittleEndian.PutUint32(header[16:20], overlayFormatVersion)
	binary.LittleEndian.PutUint32(header[20:24], 0)
	binary.LittleEndian.PutUint64(header[24:32], payloadSize)
	copy(header[32:64], payloadSHA256[:])
	return header
}

// ExtractPayload extracts the embedded Inno Setup executable from exePath into
// destPath while verifying its SHA-256 digest and reporting copy progress.
func ExtractPayload(exePath string, destPath string, onProgress func(written, total int64)) error {
	source, err := os.Open(exePath)
	if err != nil {
		return fmt.Errorf("open installer executable: %w", err)
	}
	defer source.Close()

	info, err := source.Stat()
	if err != nil {
		return fmt.Errorf("stat installer executable: %w", err)
	}
	header, err := FindOverlay(source, info.Size())
	if err != nil {
		return err
	}

	dest, err := os.OpenFile(destPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o700)
	if err != nil {
		return fmt.Errorf("create extracted payload: %w", err)
	}

	cleanup := true
	defer func() {
		_ = dest.Close()
		if cleanup {
			_ = os.Remove(destPath)
		}
	}()

	hasher := sha256.New()
	reader := io.NewSectionReader(source, header.PayloadOffset, header.PayloadSize)
	buf := make([]byte, 256*1024)
	var written int64
	for {
		n, readErr := reader.Read(buf)
		if n > 0 {
			if _, writeErr := dest.Write(buf[:n]); writeErr != nil {
				return fmt.Errorf("write extracted payload: %w", writeErr)
			}
			_, _ = hasher.Write(buf[:n])
			written += int64(n)
			if onProgress != nil {
				onProgress(written, header.PayloadSize)
			}
		}
		if errors.Is(readErr, io.EOF) {
			break
		}
		if readErr != nil {
			return fmt.Errorf("read installer payload: %w", readErr)
		}
	}

	if written != header.PayloadSize {
		return fmt.Errorf("extracted payload size mismatch: got %d, want %d", written, header.PayloadSize)
	}
	if !bytes.Equal(hasher.Sum(nil), header.PayloadSHA256[:]) {
		return errors.New("extracted installer payload failed SHA-256 integrity verification")
	}
	if err := dest.Sync(); err != nil {
		return fmt.Errorf("flush extracted payload: %w", err)
	}
	cleanup = false
	return nil
}
