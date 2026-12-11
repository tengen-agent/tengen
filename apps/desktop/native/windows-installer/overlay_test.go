package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"os"
	"path/filepath"
	"testing"
)

// buildMinimalPE creates a minimal valid PE32+ binary whose single section
// ends at offset 0x400 (1024 bytes), usable on both Linux and Windows tests.
func buildMinimalPE() []byte {
	const (
		peOffset      = 0x80
		optHeaderSize = 0xF0 // PE32+ standard optional header
		sectionOffset = 0x200
		sectionSize   = 0x200
	)
	buf := make([]byte, sectionOffset+sectionSize)
	// DOS header
	buf[0] = 'M'
	buf[1] = 'Z'
	binary.LittleEndian.PutUint32(buf[0x3C:0x40], peOffset)

	// PE signature
	copy(buf[peOffset:peOffset+4], []byte{'P', 'E', 0, 0})

	// COFF FileHeader (20 bytes)
	coff := peOffset + 4
	binary.LittleEndian.PutUint16(buf[coff+0:coff+2], 0x8664) // IMAGE_FILE_MACHINE_AMD64
	binary.LittleEndian.PutUint16(buf[coff+2:coff+4], 1)      // NumberOfSections
	binary.LittleEndian.PutUint16(buf[coff+16:coff+18], optHeaderSize)
	binary.LittleEndian.PutUint16(buf[coff+18:coff+20], 0x0022) // EXECUTABLE_IMAGE | LARGE_ADDRESS_AWARE

	// OptionalHeader64 (magic = 0x20B, NumberOfRvaAndSizes = 16 at offset 108)
	opt := coff + 20
	binary.LittleEndian.PutUint16(buf[opt+0:opt+2], 0x20B)
	binary.LittleEndian.PutUint32(buf[opt+108:opt+112], 16)

	// First SectionHeader (40 bytes)
	sec := opt + optHeaderSize
	copy(buf[sec:sec+8], []byte(".text\x00\x00\x00"))
	binary.LittleEndian.PutUint32(buf[sec+8:sec+12], sectionSize)    // VirtualSize
	binary.LittleEndian.PutUint32(buf[sec+12:sec+16], 0x1000)        // VirtualAddress
	binary.LittleEndian.PutUint32(buf[sec+16:sec+20], sectionSize)   // SizeOfRawData
	binary.LittleEndian.PutUint32(buf[sec+20:sec+24], sectionOffset) // PointerToRawData

	return buf
}

func TestFindOverlayAndExtractPayload_AuthenticodeSafe(t *testing.T) {
	stub := buildMinimalPE()
	// Simulate 16 bytes of padding before overlay and an Authenticode
	// WIN_CERTIFICATE table appended AFTER the payload.
	padding := bytes.Repeat([]byte{0x00}, 16)
	payload := bytes.Repeat([]byte("INNO-SETUP-PAYLOAD-CHUNK-"), 500)
	fakeAuthenticodeCert := bytes.Repeat([]byte{0xAB}, 4096)

	digest := sha256.Sum256(payload)
	header := EncodeOverlayHeader(uint64(len(payload)), digest)

	var combined bytes.Buffer
	combined.Write(stub)
	combined.Write(padding)
	combined.Write(header)
	combined.Write(payload)
	combined.Write(fakeAuthenticodeCert)

	dir := t.TempDir()
	outerPath := filepath.Join(dir, "Tengen-0.1.1-win-x64.exe")
	extractedPath := filepath.Join(dir, "inner.exe")
	if err := os.WriteFile(outerPath, combined.Bytes(), 0o600); err != nil {
		t.Fatalf("write outer exe: %v", err)
	}

	var progressCalls int
	if err := ExtractPayload(outerPath, extractedPath, func(written, total int64) {
		progressCalls++
		if total != int64(len(payload)) {
			t.Fatalf("unexpected total %d, want %d", total, len(payload))
		}
	}); err != nil {
		t.Fatalf("ExtractPayload failed: %v", err)
	}
	if progressCalls == 0 {
		t.Fatalf("expected progress callback to be invoked")
	}

	got, err := os.ReadFile(extractedPath)
	if err != nil {
		t.Fatalf("read extracted payload: %v", err)
	}
	if !bytes.Equal(got, payload) {
		t.Fatalf("extracted payload mismatch: got %d bytes, want %d bytes", len(got), len(payload))
	}
}

func TestExtractPayload_RejectsTamperedPayload(t *testing.T) {
	stub := buildMinimalPE()
	payload := []byte("original inno payload bytes")
	digest := sha256.Sum256(payload)
	header := EncodeOverlayHeader(uint64(len(payload)), digest)

	tampered := append([]byte(nil), payload...)
	tampered[0] ^= 0xFF

	var combined bytes.Buffer
	combined.Write(stub)
	combined.Write(header)
	combined.Write(tampered)

	dir := t.TempDir()
	outerPath := filepath.Join(dir, "tampered.exe")
	extractedPath := filepath.Join(dir, "inner.exe")
	if err := os.WriteFile(outerPath, combined.Bytes(), 0o600); err != nil {
		t.Fatalf("write tampered exe: %v", err)
	}

	err := ExtractPayload(outerPath, extractedPath, nil)
	if err == nil || !bytes.Contains([]byte(err.Error()), []byte("SHA-256")) {
		t.Fatalf("expected SHA-256 verification failure, got: %v", err)
	}
	if _, err := os.Stat(extractedPath); !os.IsNotExist(err) {
		t.Fatalf("expected tampered extracted file to be cleaned up")
	}
}

func TestFindOverlay_MissingOverlayReturnsError(t *testing.T) {
	stub := buildMinimalPE()
	_, err := FindOverlay(bytes.NewReader(stub), int64(len(stub)))
	if err == nil || !bytes.Contains([]byte(err.Error()), []byte("overlay not found")) {
		t.Fatalf("expected missing overlay error, got: %v", err)
	}
}
