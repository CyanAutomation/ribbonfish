package display

import (
	"bytes"
	"context"
	"errors"
	"image"
	"image/color"
	"image/draw"
	"io"
	"math"
	"strings"
	"sync"

	"golang.org/x/image/font"
	"golang.org/x/image/font/gofont/gobold"
	"golang.org/x/image/font/gofont/gomono"
	"golang.org/x/image/font/gofont/goregular"
	"golang.org/x/image/font/opentype"
	"golang.org/x/image/math/fixed"
)

// PairingStatus is one enrollment state the Worker returns to an agent.
type PairingStatus string

const (
	PairingPending  PairingStatus = "pending"
	PairingRejected PairingStatus = "rejected"
	PairingDisabled PairingStatus = "disabled"
	PairingUnknown  PairingStatus = "unknown"
)

// ManagementConnectivity records only whether a signed enrollment poll just
// succeeded or failed. Unknown connectivity is never rendered as healthy.
type ManagementConnectivity string

const (
	ManagementConnectionUnknown ManagementConnectivity = "unknown"
	ManagementReachable         ManagementConnectivity = "reachable"
	ManagementUnavailable       ManagementConnectivity = "unavailable"
)

// PairingPresentation contains identity and state from the enrollment
// protocol. The verification code is never shortened or replaced.
type PairingPresentation struct {
	Status       PairingStatus
	DeviceName   string
	Fingerprint  string
	Connectivity ManagementConnectivity
}

// PairingState controls the temporary enrollment message shown on displays.
type PairingState struct {
	mu           sync.RWMutex
	status       PairingStatus
	deviceID     string
	fingerprint  string
	connectivity ManagementConnectivity
}

// NewPairingState creates an enrollment screen in the pending state.
func NewPairingState(deviceID, fingerprint string) *PairingState {
	return &PairingState{
		status: PairingPending, deviceID: deviceID, fingerprint: fingerprint,
		connectivity: ManagementConnectionUnknown,
	}
}

// SetStatus updates the visible enrollment state. An empty status clears it;
// unsupported values fail closed to an unavailable state.
func (state *PairingState) SetStatus(status string) {
	normalized := PairingStatus(strings.ToLower(strings.TrimSpace(status)))
	switch normalized {
	case "":
	case PairingPending, PairingRejected, PairingDisabled:
	default:
		normalized = PairingUnknown
	}
	state.mu.Lock()
	state.status = normalized
	state.mu.Unlock()
}

// SetConnectivity records the outcome of the most recent enrollment poll.
func (state *PairingState) SetConnectivity(connectivity ManagementConnectivity) {
	if connectivity != ManagementReachable && connectivity != ManagementUnavailable {
		connectivity = ManagementConnectionUnknown
	}
	state.mu.Lock()
	state.connectivity = connectivity
	state.mu.Unlock()
}

// Clear removes the enrollment message after approval.
func (state *PairingState) Clear() { state.SetStatus("") }

func (state *PairingState) snapshot() PairingPresentation {
	state.mu.RLock()
	defer state.mu.RUnlock()
	return PairingPresentation{
		Status: state.status, DeviceName: state.deviceID, Fingerprint: state.fingerprint,
		Connectivity: state.connectivity,
	}
}

// PairingOutput temporarily replaces playlist frames with an approval screen.
type PairingOutput struct {
	backend Output
	state   *PairingState

	mu           sync.Mutex
	cachedState  PairingPresentation
	cachedBounds image.Rectangle
	cachedFrame  *image.RGBA
}

// NewPairingOutput wraps a display backend with the device approval screen.
func NewPairingOutput(backend Output, state *PairingState) *PairingOutput {
	return &PairingOutput{backend: backend, state: state}
}

func (output *PairingOutput) Present(ctx context.Context, displayID string, frame image.Image) error {
	presentation := output.state.snapshot()
	if presentation.Status == "" {
		return output.backend.Present(ctx, displayID, frame)
	}
	output.mu.Lock()
	if output.cachedFrame == nil || output.cachedState != presentation || output.cachedBounds != frame.Bounds() {
		output.cachedFrame = renderPairingScreen(frame.Bounds(), presentation)
		output.cachedState = presentation
		output.cachedBounds = frame.Bounds()
	}
	card := output.cachedFrame
	output.mu.Unlock()
	return output.backend.Present(ctx, displayID, card)
}

func (output *PairingOutput) Close() error { return output.backend.Close() }

// DisplayAvailable preserves backend availability information through the
// pairing overlay.
func (output *PairingOutput) DisplayAvailable(displayID string) bool {
	availability, ok := output.backend.(Availability)
	return !ok || availability.DisplayAvailable(displayID)
}

// RenderPairingCard creates a self-contained bitmap without runtime font
// lookup or graphics-device dependencies.
func RenderPairingCard(bounds image.Rectangle, status, deviceID, fingerprint string) *image.RGBA {
	return renderPairingScreen(bounds, PairingPresentation{
		Status:     PairingStatus(strings.ToLower(strings.TrimSpace(status))),
		DeviceName: deviceID, Fingerprint: fingerprint,
		Connectivity: ManagementConnectionUnknown,
	})
}

type pairingPalette struct {
	background color.RGBA
	panel      color.RGBA
	panelEdge  color.RGBA
	codePanel  color.RGBA
	text       color.RGBA
	muted      color.RGBA
	teal       color.RGBA
	amber      color.RGBA
	red        color.RGBA
	blue       color.RGBA
}

var officePalette = pairingPalette{
	background: color.RGBA{R: 10, G: 25, B: 44, A: 255},
	panel:      color.RGBA{R: 18, G: 40, B: 65, A: 255},
	panelEdge:  color.RGBA{R: 58, G: 91, B: 126, A: 255},
	codePanel:  color.RGBA{R: 9, G: 24, B: 42, A: 255},
	text:       color.RGBA{R: 244, G: 248, B: 252, A: 255},
	muted:      color.RGBA{R: 190, G: 204, B: 220, A: 255},
	teal:       color.RGBA{R: 43, G: 205, B: 168, A: 255},
	amber:      color.RGBA{R: 255, G: 191, B: 71, A: 255},
	red:        color.RGBA{R: 255, G: 105, B: 121, A: 255},
	blue:       color.RGBA{R: 93, G: 166, B: 255, A: 255},
}

type pairingMessage struct {
	heading     string
	instruction string
	icon        string
	accent      color.RGBA
}

func pairingMessageFor(status PairingStatus) pairingMessage {
	switch status {
	case PairingPending:
		return pairingMessage{
			heading:     "Awaiting approval",
			instruction: "Compare this verification code in Ribbonfish Management before approving this device.",
			icon:        "clock", accent: officePalette.amber,
		}
	case PairingRejected:
		return pairingMessage{
			heading:     "Approval request rejected",
			instruction: "Ask an administrator to review this request before trying again.",
			icon:        "cross", accent: officePalette.red,
		}
	case PairingDisabled:
		return pairingMessage{
			heading:     "Device disabled",
			instruction: "Ask an administrator to enable this device in Ribbonfish Management.",
			icon:        "pause", accent: officePalette.amber,
		}
	default:
		return pairingMessage{
			heading:     "Enrollment status unavailable",
			instruction: "Do not approve from this screen. Check this device in Ribbonfish Management.",
			icon:        "unknown", accent: officePalette.blue,
		}
	}
}

type pairingScreenLayout struct {
	Heading          string
	InstructionLines []string
	DeviceNameLines  []string
	CodeLines        []string
	CodeLineWidths   []int
	ConnectionLabel  string
	Panel            image.Rectangle
	SafeMargin       int
	ContentWidth     int
	headingX         int
	headingBaseline  int
	iconCenter       image.Point
	iconSize         int
	deviceLabelY     int
	deviceY          []int
	instructionY     []int
	codeLabelY       int
	codeY            []int
	codePanel        image.Rectangle
	connectionX      int
	connectionY      int
	headingFace      font.Face
	deviceFace       font.Face
	bodyFace         font.Face
	labelFace        font.Face
	codeFace         font.Face
	faces            []io.Closer
}

func (layout *pairingScreenLayout) Close() {
	for _, face := range layout.faces {
		_ = face.Close()
	}
}

func layoutPairingScreen(bounds image.Rectangle, presentation PairingPresentation) (*pairingScreenLayout, error) {
	if bounds.Empty() {
		return nil, errors.New("pairing screen bounds must not be empty")
	}
	status := presentation.Status
	if status != PairingPending && status != PairingRejected && status != PairingDisabled {
		status = PairingUnknown
	}
	message := pairingMessageFor(status)
	scale := math.Min(float64(bounds.Dx())/1920, float64(bounds.Dy())/1080)
	safeMargin := max(8, int(math.Round(48*scale)))
	panelWidth := min(bounds.Dx()-2*safeMargin, max(1, int(math.Round(1480*scale))))
	panelHeight := bounds.Dy() - 2*safeMargin
	if panelWidth < 1 || panelHeight < 1 {
		return nil, errors.New("pairing screen bounds are too small for safe margins")
	}
	panel := image.Rect(
		bounds.Min.X+(bounds.Dx()-panelWidth)/2,
		bounds.Min.Y+(bounds.Dy()-panelHeight)/2,
		bounds.Min.X+(bounds.Dx()-panelWidth)/2+panelWidth,
		bounds.Min.Y+(bounds.Dy()-panelHeight)/2+panelHeight,
	)
	padding := max(8, int(math.Round(44*scale)))
	contentWidth := panel.Dx() - 2*padding
	if contentWidth < 1 {
		return nil, errors.New("pairing screen has no content width")
	}

	// Go's embedded Go Fonts keep the agent independent from installed fonts,
	// with a monospaced face for the complete verification code.
	minimums := [5]int{15, 10, 9, 9, 9}
	if bounds.Dx() >= 640 {
		minimums = [5]int{20, 14, 11, 10, 15}
	}
	headingSize := max(minimums[0], int(math.Round(46*scale)))
	deviceSize := max(minimums[1], int(math.Round(25*scale)))
	bodySize := max(minimums[2], int(math.Round(18*scale)))
	labelSize := max(minimums[3], int(math.Round(15*scale)))
	codeSize := max(minimums[4], int(math.Round(27*scale)))
	headingFace, headingClose, err := newPairingFace(gobold.TTF, headingSize)
	if err != nil {
		return nil, err
	}
	deviceFace, deviceClose, err := newPairingFace(gobold.TTF, deviceSize)
	if err != nil {
		_ = headingClose.Close()
		return nil, err
	}
	bodyFace, bodyClose, err := newPairingFace(goregular.TTF, bodySize)
	if err != nil {
		_ = headingClose.Close()
		_ = deviceClose.Close()
		return nil, err
	}
	labelFace, labelClose, err := newPairingFace(gobold.TTF, labelSize)
	if err != nil {
		_ = headingClose.Close()
		_ = deviceClose.Close()
		_ = bodyClose.Close()
		return nil, err
	}
	codeFace, codeClose, err := newPairingFace(gomono.TTF, codeSize)
	if err != nil {
		_ = headingClose.Close()
		_ = deviceClose.Close()
		_ = bodyClose.Close()
		_ = labelClose.Close()
		return nil, err
	}
	layout := &pairingScreenLayout{
		Heading: message.heading, ConnectionLabel: connectionLabel(presentation.Connectivity),
		Panel: panel, SafeMargin: safeMargin, ContentWidth: contentWidth,
		headingFace: headingFace, deviceFace: deviceFace, bodyFace: bodyFace,
		labelFace: labelFace, codeFace: codeFace,
		faces: []io.Closer{headingClose, deviceClose, bodyClose, labelClose, codeClose},
	}
	deviceName := strings.TrimSpace(presentation.DeviceName)
	if deviceName == "" {
		deviceName = "Unknown device"
	}
	layout.DeviceNameLines = wrapPairingText(deviceName, deviceFace, contentWidth)
	layout.InstructionLines = wrapPairingText(message.instruction, bodyFace, contentWidth)
	layout.CodeLines = wrapPairingCode(presentation.Fingerprint, codeFace, contentWidth)
	if len(layout.CodeLines) == 0 {
		layout.CodeLines = []string{""}
	}
	for _, line := range layout.CodeLines {
		layout.CodeLineWidths = append(layout.CodeLineWidths, measurePairingText(codeFace, line))
	}

	lineHeight := func(face font.Face, leading float64) int {
		return max(1, int(math.Ceil(float64(face.Metrics().Height.Ceil())*leading)))
	}
	headingH := lineHeight(headingFace, 1.12)
	deviceH := lineHeight(deviceFace, 1.15)
	bodyH := lineHeight(bodyFace, 1.28)
	labelH := lineHeight(labelFace, 1.2)
	codeH := lineHeight(codeFace, 1.28)
	iconSize := max(18, int(math.Round(58*scale)))
	sectionGap := max(5, int(math.Round(24*scale)))
	shortGap := max(3, int(math.Round(9*scale)))
	codePadding := max(6, int(math.Round(20*scale)))
	codeBoxHeight := len(layout.CodeLines)*codeH + 2*codePadding
	contentHeight := max(headingH, iconSize) + 3*sectionGap + 2*labelH + shortGap +
		len(layout.DeviceNameLines)*deviceH + len(layout.InstructionLines)*bodyH + codeBoxHeight
	availableHeight := panel.Dy() - 2*padding
	if contentHeight > availableHeight {
		reduction := contentHeight - availableHeight
		sectionGap = max(3, sectionGap-min(reduction/3, sectionGap-3))
		shortGap = max(2, shortGap-min(reduction/6, shortGap-2))
		contentHeight = max(headingH, iconSize) + 3*sectionGap + 2*labelH + shortGap +
			len(layout.DeviceNameLines)*deviceH + len(layout.InstructionLines)*bodyH + codeBoxHeight
	}
	if contentHeight > availableHeight {
		layout.Close()
		return nil, errors.New("pairing content cannot fit inside the selected display mode")
	}

	contentTop := panel.Min.Y + padding + (availableHeight-contentHeight)/2
	centerX := bounds.Min.X + bounds.Dx()/2
	headingWidth := measurePairingText(headingFace, message.heading)
	headingTotal := iconSize + shortGap*2 + headingWidth
	layout.iconSize = iconSize
	layout.iconCenter = image.Pt(centerX-headingTotal/2+iconSize/2, contentTop+max(headingH, iconSize)/2)
	layout.headingX = centerX - headingTotal/2 + iconSize + shortGap*2
	layout.headingBaseline = contentTop + (max(headingH, iconSize)-headingH)/2 + headingFace.Metrics().Ascent.Ceil()
	cursor := contentTop + max(headingH, iconSize) + sectionGap
	layout.deviceLabelY = cursor + labelFace.Metrics().Ascent.Ceil()
	cursor += labelH + shortGap
	layout.deviceY = lineBaselines(cursor, deviceFace, len(layout.DeviceNameLines), deviceH)
	cursor += len(layout.DeviceNameLines)*deviceH + sectionGap
	layout.instructionY = lineBaselines(cursor, bodyFace, len(layout.InstructionLines), bodyH)
	cursor += len(layout.InstructionLines)*bodyH + sectionGap
	layout.codeLabelY = cursor + labelFace.Metrics().Ascent.Ceil()
	cursor += labelH + shortGap
	layout.codePanel = image.Rect(panel.Min.X+padding, cursor, panel.Max.X-padding, cursor+codeBoxHeight)
	codeTop := cursor + codePadding
	layout.codeY = lineBaselines(codeTop, codeFace, len(layout.CodeLines), codeH)
	if layout.ConnectionLabel != "" {
		layout.connectionX = panel.Max.X - padding - measurePairingText(labelFace, layout.ConnectionLabel)
		layout.connectionY = panel.Min.Y + padding + labelFace.Metrics().Ascent.Ceil()
	}
	return layout, nil
}

func connectionLabel(connectivity ManagementConnectivity) string {
	switch connectivity {
	case ManagementReachable:
		return "Management reachable"
	case ManagementUnavailable:
		return "Management connection unavailable · retrying"
	default:
		return ""
	}
}

var (
	pairingFontsOnce sync.Once
	pairingRegular   *opentype.Font
	pairingBold      *opentype.Font
	pairingMono      *opentype.Font
	pairingFontError error
)

func newPairingFace(data []byte, size int) (font.Face, io.Closer, error) {
	return newPairingFaceFromFont(pairingFontFor(data), size)
}

func pairingFontFor(data []byte) *opentype.Font {
	pairingFontsOnce.Do(func() {
		pairingRegular, pairingFontError = opentype.Parse(goregular.TTF)
		if pairingFontError != nil {
			return
		}
		pairingBold, pairingFontError = opentype.Parse(gobold.TTF)
		if pairingFontError != nil {
			return
		}
		pairingMono, pairingFontError = opentype.Parse(gomono.TTF)
	})
	switch {
	case bytes.Equal(data, gobold.TTF):
		return pairingBold
	case bytes.Equal(data, gomono.TTF):
		return pairingMono
	default:
		return pairingRegular
	}
}

func newPairingFaceFromFont(parsed *opentype.Font, size int) (font.Face, io.Closer, error) {
	if parsed == nil {
		return nil, nil, errors.New("pairing font was not parsed")
	}
	if pairingFontError != nil {
		return nil, nil, pairingFontError
	}
	face, err := opentype.NewFace(parsed, &opentype.FaceOptions{Size: float64(size), DPI: 72, Hinting: font.HintingFull})
	if err != nil {
		return nil, nil, err
	}
	closer, ok := face.(io.Closer)
	if !ok {
		return nil, nil, errors.New("pairing font face does not support close")
	}
	return face, closer, nil
}

func lineBaselines(top int, face font.Face, count, lineHeight int) []int {
	lines := make([]int, count)
	for index := range lines {
		lines[index] = top + index*lineHeight + face.Metrics().Ascent.Ceil()
	}
	return lines
}

func measurePairingText(face font.Face, value string) int {
	drawer := font.Drawer{Face: face}
	return drawer.MeasureString(value).Ceil()
}

func wrapPairingText(value string, face font.Face, width int) []string {
	value = strings.Join(strings.Fields(value), " ")
	if value == "" {
		return []string{""}
	}
	var lines []string
	line := ""
	for _, word := range strings.Fields(value) {
		candidate := word
		if line != "" {
			candidate = line + " " + word
		}
		if measurePairingText(face, candidate) <= width {
			line = candidate
			continue
		}
		if line != "" {
			lines = append(lines, line)
			line = ""
		}
		if measurePairingText(face, word) <= width {
			line = word
			continue
		}
		for _, character := range word {
			candidate = line + string(character)
			if line != "" && measurePairingText(face, candidate) > width {
				lines = append(lines, line)
				line = string(character)
			} else {
				line = candidate
			}
		}
	}
	if line != "" {
		lines = append(lines, line)
	}
	return lines
}

func wrapPairingCode(value string, face font.Face, width int) []string {
	if value == "" {
		return []string{""}
	}
	groups := strings.Split(value, "-")
	if len(groups) == 1 {
		return wrapPairingText(value, face, width)
	}
	var lines []string
	line := ""
	for _, group := range groups {
		separator := ""
		if line != "" {
			separator = "-"
		}
		candidate := line + separator + group
		if measurePairingText(face, candidate) <= width {
			line = candidate
			continue
		}
		if line != "" {
			lines = append(lines, line+"-")
			line = ""
		}
		if measurePairingText(face, group) <= width {
			line = group
			continue
		}
		parts := wrapPairingText(group, face, width)
		if len(parts) > 1 {
			lines = append(lines, parts[:len(parts)-1]...)
			line = parts[len(parts)-1]
		} else {
			line = parts[0]
		}
	}
	if line != "" {
		lines = append(lines, line)
	}
	return lines
}

func renderPairingScreen(bounds image.Rectangle, presentation PairingPresentation) *image.RGBA {
	card := image.NewRGBA(bounds)
	fillRGBA(card, bounds, officePalette.background)
	layout, err := layoutPairingScreen(bounds, presentation)
	if err != nil {
		return card
	}
	defer layout.Close()
	message := pairingMessageFor(presentation.Status)
	fillRGBA(card, layout.Panel, officePalette.panel)
	drawRectStroke(card, layout.Panel, officePalette.panelEdge, max(1, layout.SafeMargin/12))
	drawPairingIcon(card, layout.iconCenter, layout.iconSize, message.icon, message.accent)
	drawPairingText(card, layout.headingX, layout.headingBaseline, layout.Heading, layout.headingFace, message.accent)
	drawCenteredText(card, layout.deviceLabelY, "DEVICE NAME", layout.labelFace, officePalette.muted, bounds.Min.X+bounds.Dx()/2)
	drawCenteredLines(card, layout.deviceY, layout.DeviceNameLines, layout.deviceFace, officePalette.text, bounds.Min.X+bounds.Dx()/2)
	drawCenteredLines(card, layout.instructionY, layout.InstructionLines, layout.bodyFace, officePalette.muted, bounds.Min.X+bounds.Dx()/2)
	drawCenteredText(card, layout.codeLabelY, "VERIFICATION CODE", layout.labelFace, officePalette.muted, bounds.Min.X+bounds.Dx()/2)
	fillRGBA(card, layout.codePanel, officePalette.codePanel)
	drawRectStroke(card, layout.codePanel, officePalette.panelEdge, 1)
	drawCenteredLines(card, layout.codeY, layout.CodeLines, layout.codeFace, officePalette.text, bounds.Min.X+bounds.Dx()/2)
	if layout.ConnectionLabel != "" {
		ink := officePalette.teal
		if presentation.Connectivity == ManagementUnavailable {
			ink = officePalette.amber
		}
		radius := max(2, layout.labelFace.Metrics().Height.Ceil()/5)
		drawCircle(card, image.Pt(layout.connectionX-radius*2, layout.connectionY-layout.labelFace.Metrics().Ascent.Ceil()/2), radius, ink)
		drawPairingText(card, layout.connectionX, layout.connectionY, layout.ConnectionLabel, layout.labelFace, ink)
	}
	return card
}

func drawCenteredText(target *image.RGBA, baseline int, value string, face font.Face, ink color.RGBA, centerX int) {
	drawPairingText(target, centerX-measurePairingText(face, value)/2, baseline, value, face, ink)
}

func drawCenteredLines(target *image.RGBA, baselines []int, lines []string, face font.Face, ink color.RGBA, centerX int) {
	for index, line := range lines {
		drawCenteredText(target, baselines[index], line, face, ink, centerX)
	}
}

func drawPairingText(target *image.RGBA, x, baseline int, value string, face font.Face, ink color.RGBA) {
	drawer := font.Drawer{Dst: target, Src: image.NewUniform(ink), Face: face, Dot: fixed.P(x, baseline)}
	drawer.DrawString(value)
}

func fillRGBA(target *image.RGBA, bounds image.Rectangle, value color.RGBA) {
	draw.Draw(target, bounds, image.NewUniform(value), image.Point{}, draw.Src)
}

func drawRectStroke(target *image.RGBA, bounds image.Rectangle, value color.RGBA, thickness int) {
	if bounds.Empty() {
		return
	}
	for offset := 0; offset < thickness; offset++ {
		fillRGBA(target, image.Rect(bounds.Min.X+offset, bounds.Min.Y+offset, bounds.Max.X-offset, bounds.Min.Y+offset+1), value)
		fillRGBA(target, image.Rect(bounds.Min.X+offset, bounds.Max.Y-offset-1, bounds.Max.X-offset, bounds.Max.Y-offset), value)
		fillRGBA(target, image.Rect(bounds.Min.X+offset, bounds.Min.Y+offset, bounds.Min.X+offset+1, bounds.Max.Y-offset), value)
		fillRGBA(target, image.Rect(bounds.Max.X-offset-1, bounds.Min.Y+offset, bounds.Max.X-offset, bounds.Max.Y-offset), value)
	}
}

func drawCircle(target *image.RGBA, center image.Point, radius int, ink color.RGBA) {
	radiusSquared := radius * radius
	for y := center.Y - radius; y <= center.Y+radius; y++ {
		for x := center.X - radius; x <= center.X+radius; x++ {
			dx, dy := x-center.X, y-center.Y
			if dx*dx+dy*dy <= radiusSquared && image.Pt(x, y).In(target.Bounds()) {
				target.SetRGBA(x, y, ink)
			}
		}
	}
}

func drawPairingIcon(target *image.RGBA, center image.Point, size int, icon string, ink color.RGBA) {
	radius := max(4, size/2-2)
	if icon == "clock" || icon == "unknown" {
		for y := center.Y - radius; y <= center.Y+radius; y++ {
			for x := center.X - radius; x <= center.X+radius; x++ {
				distance := int(math.Round(math.Hypot(float64(x-center.X), float64(y-center.Y))))
				if distance >= radius-2 && distance <= radius && image.Pt(x, y).In(target.Bounds()) {
					target.SetRGBA(x, y, ink)
				}
			}
		}
		if icon == "clock" {
			drawPairingLine(target, center, image.Pt(center.X, center.Y-radius/2), ink, max(2, size/13))
			drawPairingLine(target, center, image.Pt(center.X+radius/2, center.Y), ink, max(2, size/13))
		} else {
			drawPairingLine(target, image.Pt(center.X-radius/2, center.Y-radius/2), image.Pt(center.X+radius/2, center.Y-radius/2), ink, max(2, size/13))
			drawPairingLine(target, image.Pt(center.X+radius/2, center.Y-radius/2), image.Pt(center.X, center.Y+radius/4), ink, max(2, size/13))
			drawCircle(target, image.Pt(center.X, center.Y+radius/2), max(1, size/22), ink)
		}
		return
	}
	if icon == "pause" {
		bar := max(3, size/7)
		fillRGBA(target, image.Rect(center.X-radius/2, center.Y-radius/2, center.X-radius/2+bar, center.Y+radius/2), ink)
		fillRGBA(target, image.Rect(center.X+radius/2-bar, center.Y-radius/2, center.X+radius/2, center.Y+radius/2), ink)
		return
	}
	drawPairingLine(target, image.Pt(center.X-radius/2, center.Y-radius/2), image.Pt(center.X+radius/2, center.Y+radius/2), ink, max(2, size/13))
	drawPairingLine(target, image.Pt(center.X+radius/2, center.Y-radius/2), image.Pt(center.X-radius/2, center.Y+radius/2), ink, max(2, size/13))
}

func drawPairingLine(target *image.RGBA, start, end image.Point, ink color.RGBA, thickness int) {
	dx, dy := abs(end.X-start.X), abs(end.Y-start.Y)
	sx, sy := -1, -1
	if start.X < end.X {
		sx = 1
	}
	if start.Y < end.Y {
		sy = 1
	}
	err := dx - dy
	for {
		for oy := -thickness / 2; oy <= thickness/2; oy++ {
			for ox := -thickness / 2; ox <= thickness/2; ox++ {
				point := image.Pt(start.X+ox, start.Y+oy)
				if point.In(target.Bounds()) {
					target.SetRGBA(point.X, point.Y, ink)
				}
			}
		}
		if start == end {
			break
		}
		twice := 2 * err
		if twice > -dy {
			err -= dy
			start.X += sx
		}
		if twice < dx {
			err += dx
			start.Y += sy
		}
	}
}

func abs(value int) int {
	if value < 0 {
		return -value
	}
	return value
}
