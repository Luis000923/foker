@extends('layout')
@section('title', 'Libros')
@section('description', 'Catálogo de la biblioteca')
@section('canonical', '/')
@section('content')
<h1>Libros</h1>
<form method="get" action="/"><input name="q" value="{{ $q }}"><button>Buscar</button></form>
<ul>
@foreach ($books as $book)
<li><a href="/libros/{{ $book->id }}">{{ $book->title }}</a>, {{ $book->author }}: {{ number_format($book->price, 2, ',', '.') }} €</li>
@endforeach
</ul>
@if ($books->isEmpty())
<p>No hay resultados para «{{ $q }}»</p>
@endif
@endsection
