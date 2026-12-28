package store

// Store keeps orders.
type Store struct{}

func NewStore() *Store { return &Store{} }

func (s *Store) Save(id string) error { return validate(id) }
