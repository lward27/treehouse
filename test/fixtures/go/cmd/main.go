package main

import "example.com/shop/store"

type Server struct {
	db *store.Store
}

func (s *Server) Handle() { s.db.Save("a") }

func main() {
	st := store.NewStore()
	st.Save("x")
}
