package shop

// Receipt is the hand-written shape of the receipt column. Generated code decodes into it.
type Receipt struct {
	Number int64  `json:"number"`
	Shop   string `json:"shop"`
}
