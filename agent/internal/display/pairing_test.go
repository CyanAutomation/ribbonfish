package display

import (
	"context"
	"image"
	"image/color"
	"strings"
	"testing"
)

func TestNewPairingFaceFromFontRejectsNilFont(t *testing.T) {
	face, closer, err := newPairingFaceFromFont(nil, 18)
	if err == nil {
		t.Fatal("newPairingFaceFromFont(nil) returned no error")
	}
	if face != nil || closer != nil {
		t.Fatalf("newPairingFaceFromFont(nil) returned face %v and closer %v", face, closer)
	}
}

func TestPairingScreenLayoutPreservesExactFingerprintAndSafeMargins(t *testing.T) {
	const fingerprint = "a01b-2c3d-4e5f-6071-8293-a4b5-c6d7-e8f9"
	for _, size := range []image.Point{{1920, 1080}, {1280, 720}, {800, 480}, {640, 360}, {320, 240}} {
		bounds := image.Rect(0, 0, size.X, size.Y)
		layout, err := layoutPairingScreen(bounds, PairingPresentation{
			Status: PairingPending, DeviceName: "Synthetic Office Display West Europe and North America Flight Operations Terminal Seven", Fingerprint: fingerprint,
			Connectivity: ManagementReachable,
		})
		if err != nil {
			t.Fatalf("layout %dx%d: %v", size.X, size.Y, err)
		}
		if got := strings.Join(layout.CodeLines, ""); got != fingerprint {
			t.Errorf("layout %dx%d code = %q, want exact fingerprint %q", size.X, size.Y, got, fingerprint)
		}
		if len(layout.CodeLines) == 0 || len(layout.DeviceNameLines) == 0 {
			t.Errorf("layout %dx%d omitted device name or verification code", size.X, size.Y)
		}
		if !layout.Panel.In(bounds) || layout.Panel.Min.X < layout.SafeMargin || layout.Panel.Min.Y < layout.SafeMargin ||
			bounds.Max.X-layout.Panel.Max.X < layout.SafeMargin || bounds.Max.Y-layout.Panel.Max.Y < layout.SafeMargin {
			t.Errorf("layout %dx%d panel %v violates safe margin %d in %v", size.X, size.Y, layout.Panel, layout.SafeMargin, bounds)
		}
		for index, width := range layout.CodeLineWidths {
			if width > layout.ContentWidth {
				t.Errorf("layout %dx%d code line %d width %d exceeds content width %d", size.X, size.Y, index, width, layout.ContentWidth)
			}
		}
		layout.Close()
	}
}

func TestPairingScreenUsesOnlySupportedEnrollmentStatesAndHonestConnectivity(t *testing.T) {
	cases := []struct {
		status PairingStatus
		want   string
	}{
		{PairingPending, "Awaiting approval"},
		{PairingRejected, "Approval request rejected"},
		{PairingDisabled, "Device disabled"},
		{PairingUnknown, "Enrollment status unavailable"},
	}
	for _, testCase := range cases {
		layout, err := layoutPairingScreen(image.Rect(0, 0, 1280, 720), PairingPresentation{
			Status: testCase.status, DeviceName: "Synthetic Display", Fingerprint: "a01b-2c3d-4e5f-6071-8293-a4b5-c6d7-e8f9",
			Connectivity: ManagementUnavailable,
		})
		if err != nil {
			t.Fatalf("layout %q: %v", testCase.status, err)
		}
		if layout.Heading != testCase.want {
			t.Errorf("status %q heading = %q, want %q", testCase.status, layout.Heading, testCase.want)
		}
		if layout.ConnectionLabel != "Management connection unavailable · retrying" {
			t.Errorf("status %q connection label = %q", testCase.status, layout.ConnectionLabel)
		}
		if strings.Contains(strings.ToLower(layout.Heading), "connecting") || strings.Contains(strings.ToLower(layout.Heading), "approved") {
			t.Errorf("status %q invents an in-progress or completed status: %q", testCase.status, layout.Heading)
		}
		layout.Close()
	}

	layout, err := layoutPairingScreen(image.Rect(0, 0, 1280, 720), PairingPresentation{
		Status: PairingPending, DeviceName: "Synthetic Display", Fingerprint: "a01b-2c3d-4e5f-6071-8293-a4b5-c6d7-e8f9",
		Connectivity: ManagementConnectionUnknown,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer layout.Close()
	if layout.ConnectionLabel != "" {
		t.Fatalf("unknown connectivity was presented as known: %q", layout.ConnectionLabel)
	}
}

func TestPairingStateFailsClosedOnUnsupportedStatusAndTracksPollConnectivity(t *testing.T) {
	state := NewPairingState("synthetic-office-display", "a01b-2c3d-4e5f-6071-8293-a4b5-c6d7-e8f9")
	state.SetConnectivity(ManagementReachable)
	state.SetStatus("invented-status")
	snapshot := state.snapshot()
	if snapshot.Status != PairingUnknown || snapshot.Connectivity != ManagementReachable {
		t.Fatalf("unsupported status snapshot = %#v, want unavailable status and known connectivity", snapshot)
	}
	state.SetConnectivity(ManagementUnavailable)
	if got := state.snapshot().Connectivity; got != ManagementUnavailable {
		t.Fatalf("failed poll connectivity = %q, want unavailable", got)
	}
	state.Clear()
	if got := state.snapshot().Status; got != "" {
		t.Fatalf("cleared pairing status = %q, want empty", got)
	}
}

func TestPairingOutputShowsFingerprintUntilCleared(t *testing.T) {
	backend := &pairingTestOutput{}
	state := NewPairingState("ribbonfish-01", "1234-5678-90ab-cdef-1234-5678-90ab-cdef")
	output := NewPairingOutput(backend, state)
	frame := image.NewRGBA(image.Rect(0, 0, 320, 240))
	for y := 0; y < 240; y++ {
		for x := 0; x < 320; x++ {
			frame.SetRGBA(x, y, color.RGBA{R: 255, A: 255})
		}
	}
	if err := output.Present(context.Background(), "main", frame); err != nil {
		t.Fatal(err)
	}
	firstPresentation := backend.presentedFrame
	if err := output.Present(context.Background(), "main", frame); err != nil {
		t.Fatal(err)
	}
	if backend.presentedFrame != firstPresentation {
		t.Fatal("unchanged enrollment state rerendered the same pairing frame")
	}
	state.SetConnectivity(ManagementReachable)
	if err := output.Present(context.Background(), "main", frame); err != nil {
		t.Fatal(err)
	}
	if backend.presentedFrame == firstPresentation {
		t.Fatal("connectivity update reused a stale pairing frame")
	}
	if backend.lastFrame.Bounds() != frame.Bounds() {
		t.Fatalf("pairing frame bounds = %v, want %v", backend.lastFrame.Bounds(), frame.Bounds())
	}
	if got := backend.lastFrame.RGBAAt(0, 0); got.R == 255 && got.G == 0 && got.B == 0 {
		t.Fatal("pairing screen was not shown in place of the playlist frame")
	}
	brightPixels := 0
	for _, value := range backend.lastFrame.Pix {
		if value > 220 {
			brightPixels++
		}
	}
	if brightPixels < 100 {
		t.Fatalf("pairing screen has too few lit pixels: %d", brightPixels)
	}

	state.Clear()
	if err := output.Present(context.Background(), "main", frame); err != nil {
		t.Fatal(err)
	}
	want := color.RGBA{R: 255, A: 255}
	if got := backend.lastFrame.RGBAAt(0, 0); got != want {
		t.Fatalf("frame after approval = %#v, want original playlist frame", got)
	}
}

func TestPairingOutputPreservesBackendAvailability(t *testing.T) {
	backend := &availabilityPairingTestOutput{pairingTestOutput: &pairingTestOutput{}}
	output := NewPairingOutput(backend, NewPairingState("ribbonfish-01", "fingerprint"))
	if !output.DisplayAvailable("main") || output.DisplayAvailable("missing") {
		t.Fatalf("availability main=%v missing=%v, want true / false", output.DisplayAvailable("main"), output.DisplayAvailable("missing"))
	}
}

type pairingTestOutput struct {
	lastFrame      *image.RGBA
	presentedFrame image.Image
}

type availabilityPairingTestOutput struct{ *pairingTestOutput }

func (*availabilityPairingTestOutput) DisplayAvailable(displayID string) bool {
	return displayID == "main"
}

func (output *pairingTestOutput) Present(_ context.Context, _ string, frame image.Image) error {
	output.presentedFrame = frame
	output.lastFrame = image.NewRGBA(frame.Bounds())
	for y := frame.Bounds().Min.Y; y < frame.Bounds().Max.Y; y++ {
		for x := frame.Bounds().Min.X; x < frame.Bounds().Max.X; x++ {
			output.lastFrame.Set(x, y, frame.At(x, y))
		}
	}
	return nil
}

func (*pairingTestOutput) Close() error { return nil }
